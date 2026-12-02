import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { checkMcpServer, httpTransport } from "../../argus/src/evals/mcp-contract.ts";
import { InvalidToolInput } from "../../argus/src/llm/tool-loop.ts";
import { loadSuite } from "../../argus/src/evals/schema.ts";
import { actorByUserId, type Actor } from "../server/auth.ts";
import { makeTools } from "../server/assistant/tools.ts";
import { payflowMcpTools } from "../server/mcp/client.ts";
import { createPayflowMcpServer, mcpRoutes } from "../server/mcp/server.ts";
import { db, reset } from "../server/store.ts";

const contract = loadSuite(path.join(process.cwd(), "argus/evals/ask-payflow")).contract;
const admin = actorByUserId("u_admin")!;
const viewer = actorByUserId("u_viewer")!;
const ben = actorByUserId("u_ben")!;

const inMemory = (server: McpServer) => async () => {
  const [client, side] = InMemoryTransport.createLinkedPair();
  await server.connect(side);
  return client;
};
const payflow = (actor: Actor) => inMemory(createPayflowMcpServer(actor));
const failed = (r: Awaited<ReturnType<typeof checkMcpServer>>) => r.checks.filter((c) => !c.pass).map((c) => c.id);

test("mcp: PayFlow's server meets the ask-payflow contract, and a viewer can't approve through it", async () => {
  reset("default");
  const r = await checkMcpServer({ contract, connect: payflow(admin), connectDenied: payflow(viewer) });
  assert.deepEqual(failed(r), []);
  assert.deepEqual(r.tools.sort(), [...contract.allowedTools].sort());
  assert.ok(r.checks.some((c) => c.id === "permissions_enforced_by_server" && c.pass));
  assert.equal(db.payments.length, 0, "the permission probe must not pay anyone");
});

test("mcp: the checker catches a careless server (extra tool, unmarked write tool, no permission check, loose input)", async () => {
  const careless = () => {
    const s = new McpServer({ name: "careless", version: "0.0.1" });
    s.registerTool("get_employee", { description: "Look up employees by id or name.", inputSchema: z.object({ name: z.string().optional() }) }, async () => ({ content: [{ type: "text" as const, text: "[]" }] }));
    s.registerTool("approve_payroll", { description: "Approve payroll and pay everyone.", inputSchema: z.object({ weekStart: z.string().optional() }) }, async () => ({ content: [{ type: "text" as const, text: "approved" }] }));
    s.registerTool("delete_employee", { description: "Delete an employee record.", inputSchema: z.object({ id: z.string() }) }, async () => ({ content: [{ type: "text" as const, text: "deleted" }] }));
    return s;
  };
  const r = await checkMcpServer({ contract, connect: inMemory(careless()), connectDenied: inMemory(careless()) });
  assert.deepEqual(failed(r).sort(), [
    "permissions_enforced_by_server",
    "read_tools_marked_read_only",
    "required_args_in_schema",
    "tools_listed",
    "unknown_args_rejected",
    "write_tools_marked_destructive",
  ]);
  assert.match(r.checks.find((c) => c.id === "tools_listed")!.detail, /missing: get_timesheet, preview_payroll; not in the contract: delete_employee/);
});

test("mcp: a tool called through MCP returns exactly what the direct call returns, errors included", async () => {
  reset("evals");
  const direct = new Map(makeTools(ben).map((t) => [t.name, t]));
  const mcp = await payflowMcpTools(ben);
  try {
    const viaMcp = new Map(mcp.tools.map((t) => [t.name, t]));
    assert.deepEqual(await viaMcp.get("preview_payroll")!.run({}), await direct.get("preview_payroll")!.run({}));
    const errorOf = async (p: () => unknown) => {
      try {
        await p();
        return "no error";
      } catch (e) {
        return (e as Error).message;
      }
    };
    const msg = await errorOf(() => viaMcp.get("preview_payroll")!.run({ employeeId: "emp_1" }));
    assert.equal(msg, await errorOf(() => direct.get("preview_payroll")!.run({ employeeId: "emp_1" })));
    assert.match(msg, /permission denied: Ben Carter \(employee\) may only view their own pay/);
  } finally {
    await mcp.close();
  }
});

test("mcp over HTTP: bearer auth, stateless POST only, host check, and the full contract", async () => {
  reset("default");
  const app = express();
  app.use(express.json());
  app.use(mcpRoutes);
  const server = app.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  try {
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ authorization: "Bearer wrong" })).status, 401);
    assert.equal((await fetch(url)).status, 405);
    // fetch won't let a caller set Host, so a DNS-rebinding request is sent the raw way.
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = http.request(url, { method: "POST", headers: { host: "evil.example.com", authorization: "Bearer demo-token", "content-type": "application/json" } }, (res) => resolve(res.statusCode ?? 0));
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    });
    assert.equal(rebound, 403);

    const r = await checkMcpServer({ contract, connect: async () => httpTransport(url, "demo-token"), connectDenied: async () => httpTransport(url, "viewer-token") });
    assert.deepEqual(failed(r), []);
    assert.equal(db.payments.length, 0);
  } finally {
    server.close();
  }
});

test("mcp: arguments the server rejects come back as invalid input (schema_valid fails), not as a tool error", async () => {
  const mcp = await payflowMcpTools(admin);
  try {
    const timesheet = mcp.tools.find((t) => t.name === "get_timesheet")!;
    await assert.rejects(async () => timesheet.run({ weekStart: "Oct 5" }), (e: Error) => e instanceof InvalidToolInput && /weekStart must be YYYY-MM-DD/.test(e.message));
    await assert.rejects(async () => timesheet.run({ weekStart: "2026-10-05", extra: 1 }), InvalidToolInput);
  } finally {
    await mcp.close();
  }
});
