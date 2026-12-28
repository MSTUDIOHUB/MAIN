import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// process is provided by the Vite/Node config runtime.
const host = process.env.TAURI_DEV_HOST;
// Freeze the dev module graph for long headless production-chain validation.
// The harness imports real /src modules; filesystem evidence must not reload
// the page and replace a live Run with fixture startup state.
const frozenRuntimeValidation = process.env.MAIN_FROZEN_RUNTIME_E2E === "1";

// https://vite.dev/config/
export default defineConfig(async () => ({
  // Bundle the optional QuickJS interpreter into the lazily loaded offline worker.
  optimizeDeps: { include: ["quickjs-emscripten-core", "@jitl/quickjs-singlefile-browser-release-sync"] },
  worker: { rollupOptions: { output: { inlineDynamicImports: true } } },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "main-dev-e2e-preload",
      apply: "serve",
      transformIndexHtml() {
        return [
          {
            tag: "script",
            attrs: { type: "module", src: "/tests/e2e/harness/e2e.ts" },
            injectTo: "head",
          },
        ];
      },
    },
  ],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: frozenRuntimeValidation ? false : host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: frozenRuntimeValidation ? null : {
      // 3. tell Vite to ignore watching `src-tauri`
      // Also ignore workspace directories that the agent writes to during
      // execution (e.g. .protocols/, tracks/, .codely-cli/) to prevent HMR
      // from triggering a full page reload mid-task.
      ignored: [
        "**/src-tauri/**",
        // The browser workbench has its own Vite server and build output.
        // Rebuilding it must not reload an active desktop session.
        "**/remote-web/**",
        "**/cloud-gateway/remote-relay/**",
        "**/.protocols/**",
        "**/tracks/**",
        "**/.codely-cli/**",
        "**/.MAIN/**",
      ],
    },
  },
  build: {
    chunkSizeWarningLimit: 5000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");

          if (normalizedId.includes("/node_modules/@xterm/")) {
            return "xterm";
          }

          if (
            normalizedId.includes("/node_modules/react/") ||
            normalizedId.includes("/node_modules/react-dom/")
          ) {
            return "react-vendor";
          }
        },
      },
    },
  },
}));
