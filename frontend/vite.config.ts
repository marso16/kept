import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// `npm run dev` serves the UI with hot reload and forwards API calls to the
// Rust server, using PORT from the project's .env.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, "..", "");
  const server = `http://127.0.0.1:${env.PORT || "8090"}`;
  return {
    plugins: [react()],
    server: {
      proxy: {
        "/api": server,
        "/ws": { target: server, ws: true },
      },
    },
    build: { outDir: "dist", emptyOutDir: true },
  };
});
