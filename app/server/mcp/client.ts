import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { InvalidToolInput, type ToolDef } from "../../../argus/src/llm/tool-loop.ts";
import type { Actor } from "../auth.ts";
import { createPayflowMcpServer } from "./server.ts";

/** An MCP client session whose tools the assistant's tool loop can call. */
interface McpToolset {
  tools: ToolDef[];
  close(): Promise<void>;
}

/** The SDK prefixes input-schema failures with JSON-RPC's InvalidParams code. */
const INVALID_PARAMS = /^MCP error -32602: /;

/**
 * Connects to an MCP server and exposes its tools as ToolDefs. The model sees exactly the
 * schema the server lists, the server validates the input and enforces permissions, and a
 * tool error comes back as the tool's own message, as with a direct call.
 */
async function connectMcpTools(transport: Transport): Promise<McpToolset> {
  const client = new Client({ name: "payflow-assistant", version: "1.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  return {
    tools: tools.map(
      (t): ToolDef => ({
        name: t.name,
        description: t.description ?? "",
        // The server is the validator; locally anything is passed through to it.
        input: z.unknown(),
        jsonSchema: t.inputSchema,
        run: async (args) => {
          const res = await client.callTool({ name: t.name, arguments: (args ?? {}) as Record<string, unknown> });
          const content = res.content as { type: string; text?: string }[];
          const text = content.find((c) => c.type === "text")?.text ?? "";
          if (res.isError) throw INVALID_PARAMS.test(text) ? new InvalidToolInput(text.replace(INVALID_PARAMS, "")) : new Error(text);
          return text ? JSON.parse(text) : null;
        },
      }),
    ),
    close: () => client.close(),
  };
}

/** PayFlow's own MCP server for this actor, in the same process (same protocol, no network hop). */
export async function payflowMcpTools(actor: Actor): Promise<McpToolset> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createPayflowMcpServer(actor);
  await server.connect(serverSide);
  const toolset = await connectMcpTools(clientSide);
  return {
    tools: toolset.tools,
    close: async () => {
      await toolset.close();
      await server.close();
    },
  };
}
