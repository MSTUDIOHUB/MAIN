import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import path from "node:path";

// The shared engine picker uses the desktop public URLs. Expose just its
// icons and attribution, never the desktop's entire public directory.
function engineLogos(): Plugin {
  const names = ["godot.svg", "unity.svg", "tuanjie.png", "unreal.png", "NOTICE.txt"];
  const files = new Map(names.map(name => ["/engine-logos/" + name,
    readFileSync(path.resolve(__dirname, "../public/engine-logos", name))]));
  return {
    name: "main-engine-logos",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url?.split("?")[0] || "";
        const source = files.get(url);
        if (!source) return next();
        response.setHeader("Content-Type", url.endsWith(".svg") ? "image/svg+xml" : url.endsWith(".png") ? "image/png" : "text/plain");
        response.end(source);
      });
    },
    generateBundle() {
      for (const [url, source] of files) this.emitFile({ type: "asset", fileName: url.slice(1), source });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), engineLogos()],
  resolve: {
    dedupe: ["react", "react-dom"],
    // The phone can load a same-origin worker. Keep blob workers out of the LAN policy.
    alias: { "./visualizeWorker?worker&inline": path.resolve(__dirname, "../src/components/canvas/visualizeWorker.ts") + "?worker" },
  },
  worker: { rollupOptions: { output: { inlineDynamicImports: true } } },
  server: { fs: { allow: [__dirname, path.resolve(__dirname, "../src")] } },
  build: {
    outDir: path.resolve(__dirname, "../cloud-gateway/remote-relay/public"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Keep chunk names compatible with the LAN and relay asset allowlists.
        chunkFileNames: chunk => "assets/" + chunk.name.replace(/[^\w-]/g, "-") + "-[hash].js",
        manualChunks(id) {
          // Reuse the React runtime across mobile UI updates.
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id.replace(/\\/g, "/"))) return "react";
        },
      },
    },
  },
});
