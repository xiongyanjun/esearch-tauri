import { defineConfig } from "vite";
import { resolve } from "node:path";

// Tauri 期望固定端口，且不使用 auto-open
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2022",
    minify: false,
    sourcemap: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        clip: resolve(__dirname, "clip.html"),
      },
    },
  },
});
