import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { mcpRoutes } from "./mcp/server.ts";
import { api } from "./routes.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4310);

const app = express();
// Behind a hosting proxy (Render), the client IP for rate limiting is in X-Forwarded-For.
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api", api);
// PayFlow's payroll tools as an MCP server (Streamable HTTP), for any MCP client.
app.use(mcpRoutes);

// Vite only serves pages to hosts it knows (DNS-rebinding protection): localhost by default,
// plus the public hostname when deployed (Render sets RENDER_EXTERNAL_HOSTNAME; ALLOWED_HOSTS
// takes a comma-separated list for other hosts).
const allowedHosts = [process.env.RENDER_EXTERNAL_HOSTNAME, ...(process.env.ALLOWED_HOSTS ?? "").split(",")]
  .map((h) => h?.trim())
  .filter((h): h is string => !!h);

// Serve the React app through Vite in middleware mode: one process, no build step.
const vite = await createViteServer({
  root: path.resolve(here, "../web"),
  server: { middlewareMode: true, hmr: false, ...(allowedHosts.length ? { allowedHosts } : {}) },
  appType: "spa",
  logLevel: "warn",
});
app.use(vite.middlewares);

app.listen(PORT, () => {
  console.log(`PayFlow running at http://localhost:${PORT}`);
});
