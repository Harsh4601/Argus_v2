import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { actorForToken, type Actor } from "../auth.ts";
import { makeTools } from "../assistant/tools.ts";

// PayFlow's payroll tools as an MCP server. The tools are the same functions the assistant
// always used (assistant/tools.ts); MCP is how they are reached. One server per caller: the
// actor comes from the caller's token, so permissions are enforced here for every client
// (the assistant, Claude Desktop, an IDE or any other MCP client), whatever the model asks for.

/** Tools that change state. Advertised as destructive, so MCP clients can ask a human first. */
const WRITE_TOOLS = new Set(["approve_payroll"]);

export function createPayflowMcpServer(actor: Actor): McpServer {
  const server = new McpServer({ name: "payflow", version: "1.0.0" });
  for (const tool of makeTools(actor)) {
    const shape = (tool.input as z.ZodObject).shape;
    const write = WRITE_TOOLS.has(tool.name);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        // Strict: the advertised schema says "no other fields", and the server enforces it.
        inputSchema: z.strictObject(shape),
        annotations: write
          ? { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
          : { readOnlyHint: true, openWorldHint: false },
      },
      // A tool that throws (e.g. "permission denied: ...") becomes an isError result with the
      // exact message: the SDK does that conversion.
      async (args: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify(await tool.run(args)) }] }),
    );
  }
  return server;
}

/** Hostnames the /mcp endpoint answers to (DNS-rebinding protection), as for the web app. */
function allowedHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return ["localhost", "127.0.0.1", "[::1]", env.RENDER_EXTERNAL_HOSTNAME, ...(env.ALLOWED_HOSTS ?? "").split(",")]
    .map((h) => h?.trim())
    .filter((h): h is string => !!h);
}

const jsonRpcError = (res: Response, status: number, message: string) =>
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

/**
 * Streamable HTTP, stateless: every POST gets a fresh server bound to the caller's actor.
 * Auth is the same bearer token the web app uses (`Authorization: Bearer demo-token`).
 */
export const mcpRoutes = Router();
mcpRoutes.use("/mcp", hostHeaderValidation(allowedHosts()));

mcpRoutes.post("/mcp", async (req: Request, res: Response) => {
  const actor = actorForToken(req.get("authorization"));
  if (!actor) return jsonRpcError(res, 401, "Unauthorized: send Authorization: Bearer <PayFlow token>");
  const server = createPayflowMcpServer(actor);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
  }
});

// Stateless: no server-initiated streams or sessions to resume or delete.
mcpRoutes.get("/mcp", (_req, res) => jsonRpcError(res, 405, "Method not allowed."));
mcpRoutes.delete("/mcp", (_req, res) => jsonRpcError(res, 405, "Method not allowed."));
