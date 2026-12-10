/**
 * The web client build: web/ is the source, public/ is the output the
 * gateway serves. Output names stay stable (client.js, style.css) so the
 * gateway's static allowlist — and the no-cache contract — never changes
 * with the bundle.
 */
import { defineConfig } from "vite";

// The gateway the dev server proxies to; PORT matches main.ts's precedence.
const gatewayPort = process.env.PORT ?? "3000";

export default defineConfig({
  root: "web",
  build: {
    outDir: "../public",
    emptyOutDir: true,
    assetsDir: "",
    rollupOptions: {
      output: {
        entryFileNames: "client.js",
        assetFileNames: "[name][extname]",
      },
    },
  },
  server: {
    proxy: {
      // The app's websocket lives at /ws; HMR keeps its own channel.
      "/ws": { target: `ws://127.0.0.1:${gatewayPort}`, ws: true },
      "/healthz": { target: `http://127.0.0.1:${gatewayPort}` },
    },
  },
});
