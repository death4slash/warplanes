import { defineConfig } from "vite";

// npm run dev:server in another terminal for online play.
// TUNNEL=1 npm run dev  -> use when testing inside Discord through cloudflared,
// so hot reload connects over the tunnel's HTTPS port.
export default defineConfig({
  base: "./",
  envDir: "..",
  server: {
    port: 5173,
    allowedHosts: true,
    proxy: {
      "/api": "http://localhost:3001",
      "/ws": { target: "ws://localhost:3001", ws: true },
    },
    hmr: process.env.TUNNEL ? { clientPort: 443 } : undefined,
  },
  build: { target: "es2020", chunkSizeWarningLimit: 900 },
});
