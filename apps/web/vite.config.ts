import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { serviceWorkerBuild } from "./service-worker-build.ts";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react({ compiler: true }), tailwindcss(), serviceWorkerBuild()],
  optimizeDeps: { include: ["monaco-yaml/yaml.worker.js"] },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: process.env.LILAC_WEB_BACKEND_URL ?? "http://127.0.0.1:8789", ws: true },
    },
  },
  build: {
    target: "es2022",
    manifest: true,
    rollupOptions: {
      output: {
        codeSplitting: {
          // Each lazy demo shares a different subset of chat. Group those static imports
          // together, keeping the standalone computer viewer's dependencies separate.
          groups: [
            { name: "viewer", test: /\/src\/computer-viewer\.ts$/ },
            { name: "ui", test: /\/src\/components\/ui\.tsx$/ },
            { name: "messages", test: /\/src\/components\/ThreadReferenceView\.tsx$/ },
            { name: "chat", test: /\/src\/App\.tsx$/ },
          ],
        },
      },
      input: {
        main: fileURLToPath(new URL("./index.html", import.meta.url)),
        computer: fileURLToPath(new URL("./computer.html", import.meta.url)),
      },
    },
  },
});
