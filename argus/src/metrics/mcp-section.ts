import fs from "node:fs";
import path from "node:path";
import type { McpCheckReport } from "../evals/mcp-contract.ts";
import { esc } from "./html.ts";

// The MCP server's contract check on the dashboard: which tools it exposes and whether it
// enforces what the workflow contract says (schemas, annotations, input and permissions).

export function mcpSection(outDir: string): string {
  const file = path.join(outDir, "mcp", "latest.json");
  if (!fs.existsSync(file)) {
    return `<h2>MCP server contract</h2><p class="note">No check yet. Start PayFlow and run <code>npm run mcp:check</code>.</p>`;
  }
  const r: McpCheckReport & { url: string; at?: string } = JSON.parse(fs.readFileSync(file, "utf8"));
  const passed = r.checks.filter((c) => c.pass).length;
  const kpis: [string, string, string][] = [
    ["Contract checks", `${passed}/${r.checks.length}`, r.ok ? "✅ pass · no model, $0" : "❌ fail"],
    ["Tools exposed", String(r.tools.length), r.tools.join(", ")],
    ["Permissions enforced by the server", r.checks.find((c) => c.id === "permissions_enforced_by_server")?.pass ? "yes" : "no", "a caller without the permission is refused"],
  ];
  return `<h2>MCP server contract · ${esc(r.server)} · ${esc(r.url)}${r.at ? ` · ${esc(r.at.slice(0, 16).replace("T", " "))}` : ""}</h2>
<div class="grid">${kpis.map(([k, v, s]) => `<div class="kpi"><span>${esc(k)}</span><b>${esc(v)}</b><span>${esc(s)}</span></div>`).join("")}</div>
<div class="wrap" style="margin-top:12px"><table><thead><tr><th>Check</th><th>Result</th></tr></thead><tbody>
${r.checks.map((c) => `<tr><td><code>${esc(c.id)}</code></td><td class="${c.pass ? "ok" : "bad"}">${c.pass ? "✅ pass" : `❌ ${esc(c.detail)}`}</td></tr>`).join("")}
</tbody></table></div>`;
}
