import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${Number(process.env.NQ2AM_DEV_PORT ?? process.env.PORT) || 3001}`,
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: "dist"
  }
});
