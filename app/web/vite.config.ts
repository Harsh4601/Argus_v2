import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// cacheDir lives next to the app (not in node_modules) so parallel git worktrees,
// which share a symlinked node_modules, never clobber each other's optimized deps.
export default defineConfig({ plugins: [react()], cacheDir: ".vite" });
