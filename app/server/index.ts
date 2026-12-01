import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { api } from "./routes.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4310);

const app = express();
// Behind a hosting proxy (Render), the client IP for rate limiting is in X-Forwarded-For.
app.set("trust proxy", 1);
app.use(express.json());
app.use("/api", api);

// Serve the React app through Vite in middleware mode: one process, no build step.
const vite = await createViteServer({
  root: path.resolve(here, "../web"),
  server: { middlewareMode: true, hmr: false },
  appType: "spa",
  logLevel: "warn",
});
app.use(vite.middlewares);

app.listen(PORT, () => {
  console.log(`PayFlow running at http://localhost:${PORT}`);
});
