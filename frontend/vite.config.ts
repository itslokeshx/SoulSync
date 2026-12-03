import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/",
  plugins: [react()],
  resolve: {
    alias: {
      "@": "/src",
    },
  },
  server: {
    port: 5173,
    // Required for Google OAuth popup to postMessage credentials back to the page.
    // Without these, Chrome blocks window.postMessage from accounts.google.com
    // and the credential is never delivered → backend gets nothing → 401.
    headers: {
      "Cross-Origin-Opener-Policy": "unsafe-none",
      "Cross-Origin-Embedder-Policy": "unsafe-none",
    },
    proxy: {
      "/api": {
        target: "http://localhost:4000",
        changeOrigin: true,
      },
      "/socket.io": {
        target: "http://localhost:4000",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (
            id.includes("/react/") ||
            id.includes("/react-dom/") ||
            id.includes("/react-router-dom/")
          ) {
            return "vendor-react";
          }
          if (id.includes("/framer-motion/") || id.includes("/motion-dom/")) {
            return "vendor-motion";
          }
          if (id.includes("/lucide-react/")) {
            return "vendor-icons";
          }
          if (id.includes("/firebase/")) {
            return "vendor-firebase";
          }
          if (id.includes("/axios/")) {
            return "vendor-http";
          }
          if (id.includes("/@tanstack/")) {
            return "vendor-query";
          }
          if (id.includes("/socket.io-client/") || id.includes("/engine.io-client/")) {
            return "vendor-socket";
          }
          if (id.includes("/three/")) {
            return "vendor-three";
          }
        },
      },
    },
  },
});
