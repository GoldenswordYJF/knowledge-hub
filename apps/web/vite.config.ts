import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api/v1": "http://127.0.0.1:4000",
      "/auth": "http://127.0.0.1:4000",
      "/spaces": "http://127.0.0.1:4000",
      "/pages": "http://127.0.0.1:4000",
      "/search": "http://127.0.0.1:4000",
      "/ai": "http://127.0.0.1:4000",
      "/admin": "http://127.0.0.1:4000",
      "/invites": "http://127.0.0.1:4000",
      "/uploads": "http://127.0.0.1:4000",
      "/jobs": "http://127.0.0.1:4000",
      "/health": "http://127.0.0.1:4000",
    },
  },
  build: { outDir: "dist" },
});