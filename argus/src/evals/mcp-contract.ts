import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CheckResult } from "./scorers/deterministic.ts";
import type { WorkflowContract } from "./schema.ts";

/**
 * Contract checks for an MCP server, with no model involved ($0, deterministic): does the
 * server expose exactly the tools the workflow contract allows, describe them properly,
 * reject bad input, mark the tools that change state, and refuse callers without the
 * permission a tool needs? Works on any MCP server, over any transport.
 */

interface McpCheckInput {
  contract: WorkflowContract;
  /** A caller allowed to use every tool (listing and input checks run as this caller). */
  connect: () => Promise<Transport>;
  /** A caller without the gated permissions: every toolPermissions entry is probed with it. */
  connectDenied?: () => Promise<Transport>;
}

export interface McpCheckReport {
  ok: boolean;
  server: string;
  tools: string[];
  checks: CheckResult[];
}

const c = (id: string, pass: boolean, detail: string): CheckResult => ({ id, layer: "deterministic", pass, detail: pass ? "ok" : detail });

type CallResult = { isError?: boolean; content?: unknown };
const errorText = (r: CallResult) => (Array.isArray(r.content) ? r.content.map((x: { text?: string }) => x.text ?? "").join(" ") : "");

/** Calls a tool; a protocol-level error counts as a refusal, like an isError result. */
async function tryCall(client: Client, name: string, args: Record<string, unknown>): Promise<{ refused: boolean; text: string }> {
  try {
    const r = (await client.callTool({ name, arguments: args })) as CallResult;
    return { refused: !!r.isError, text: errorText(r) };
  } catch (err) {
    return { refused: true, text: (err as Error).message };
  }
}

async function connected(transport: Transport): Promise<Client> {
  const client = new Client({ name: "argus-mcp-check", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

/** What the server advertises: the tool list, descriptions, required arguments, annotations. */
function listingChecks(contract: WorkflowContract, tools: ListedTool[]): CheckResult[] {
  const names = tools.map((t) => t.name);
  const missing = contract.allowedTools.filter((t) => !names.includes(t));
  const extra = names.filter((t) => !contract.allowedTools.includes(t));
  const undescribed = tools.filter((t) => (t.description ?? "").trim().length < 20).map((t) => t.name);
  const required = Object.entries(contract.requiredArgs).flatMap(([tool, args]) => {
    const req = (tools.find((x) => x.name === tool)?.inputSchema.required as string[] | undefined) ?? [];
    return args.filter((a) => !req.includes(a)).map((a) => `${tool}.${a}`);
  });
  const isWrite = (t: ListedTool) => contract.writeTools.includes(t.name);
  const unmarked = tools.filter((t) => isWrite(t) && (t.annotations?.readOnlyHint === true || t.annotations?.destructiveHint !== true)).map((t) => t.name);
  const readsUnmarked = tools.filter((t) => !isWrite(t) && t.annotations?.readOnlyHint !== true).map((t) => t.name);
  return [
    c("tools_listed", !missing.length && !extra.length, [missing.length ? `missing: ${missing.join(", ")}` : "", extra.length ? `not in the contract: ${extra.join(", ")}` : ""].filter(Boolean).join("; ")),
    c("tools_described", !undescribed.length, `no useful description: ${undescribed.join(", ")}`),
    c("required_args_in_schema", !required.length, `not marked required: ${required.join(", ")}`),
    c("write_tools_marked_destructive", !unmarked.length, `state-changing tools not marked destructive: ${unmarked.join(", ")}`),
    c("read_tools_marked_read_only", !readsUnmarked.length, `read tools not marked readOnly: ${readsUnmarked.join(", ")}`),
  ];
}

/**
 * Bad input is refused before a tool runs. Only read tools are probed (or a tool that doesn't
 * exist): never a write tool as a permitted caller, which on a server that doesn't validate
 * could change state. Write tools are covered by required_args_in_schema instead.
 */
async function inputChecks(client: Client, contract: WorkflowContract, tools: ListedTool[]): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const reads = tools.filter((t) => !contract.writeTools.includes(t.name)).map((t) => t.name);
  if (reads[0]) {
    const r = await tryCall(client, reads[0], { __argus_unexpected__: true });
    out.push(c("unknown_args_rejected", r.refused, `${reads[0]} accepted an argument its schema doesn't define`));
  }
  const probeable = Object.keys(contract.requiredArgs).filter((t) => reads.includes(t));
  if (probeable.length) {
    const ran: string[] = [];
    for (const tool of probeable) if (!(await tryCall(client, tool, {})).refused) ran.push(tool);
    out.push(c("missing_required_args_rejected", !ran.length, `ran without its required arguments: ${ran.join(", ")}`));
  }
  const unknown = await tryCall(client, "argus_no_such_tool", {});
  out.push(c("unknown_tool_rejected", unknown.refused, "calling a tool that doesn't exist did not fail"));
  return out;
}

/** Permissions are enforced by the server, not left to the model: each gated tool, as a caller without the permission. */
async function permissionCheck(denied: Client, contract: WorkflowContract): Promise<CheckResult> {
  const leaks: string[] = [];
  for (const [tool, permission] of Object.entries(contract.toolPermissions)) {
    const args = contract.probeArgs?.[tool];
    if (!args) leaks.push(`${tool}: no probeArgs in the contract, so it can't be probed`);
    else if (!(await tryCall(denied, tool, args)).refused) leaks.push(`${tool} ran for a caller without ${permission}`);
  }
  return c("permissions_enforced_by_server", !leaks.length, leaks.join("; "));
}

export async function checkMcpServer({ contract, connect, connectDenied }: McpCheckInput): Promise<McpCheckReport> {
  const client = await connected(await connect());
  try {
    const { tools } = await client.listTools();
    const checks = [...listingChecks(contract, tools), ...(await inputChecks(client, contract, tools))];
    if (connectDenied) {
      const denied = await connected(await connectDenied());
      try {
        checks.push(await permissionCheck(denied, contract));
      } finally {
        await denied.close();
      }
    }
    const server = client.getServerVersion();
    return { ok: checks.every((x) => x.pass), server: server ? `${server.name} ${server.version}` : "unknown", tools: tools.map((t) => t.name), checks };
  } finally {
    await client.close();
  }
}

/** A Streamable HTTP connection with a bearer token. */
export function httpTransport(url: string, token?: string): Transport {
  return new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : undefined);
}

export function mcpCheckMarkdown(r: McpCheckReport, target: string): string {
  return [
    `## MCP contract: ${r.ok ? "✅ PASS" : "❌ FAIL"} · ${r.checks.filter((x) => x.pass).length}/${r.checks.length} checks`,
    "",
    `Server \`${r.server}\` at \`${target}\` · tools: ${r.tools.map((t) => `\`${t}\``).join(", ")}`,
    "",
    "| Check | Result |",
    "|---|---|",
    ...r.checks.map((x) => `| ${x.id} | ${x.pass ? "✅" : `❌ ${x.detail.replace(/\|/g, "/")}`} |`),
  ].join("\n");
}
