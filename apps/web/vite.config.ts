import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import maps from "./src/coast/mapkit-config.json" with { type: "json" };
import { resolveWebBuildIdentity } from "../../scripts/lib/build-identity.mjs";
import { extractCssReferencePaths } from "../../scripts/lib/static-assets-smoke.mjs";

const {
  sourceRevision,
  clientBuildDigest
} = resolveWebBuildIdentity();
const buildIdentity = { sourceRevision, clientBuildDigest };

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "surf-mapkit-headers",
      writeBundle({ dir }) {
        if (!dir || !maps.token.trim() || !maps.domain.trim()) return;
        // Only opt-in builds need Apple resources and WebAssembly. Leave public/ untouched.
        const path = resolve(dir, "_headers");
        const cdn = "https://*.apple-mapkit.com";
        const headers = readFileSync(path, "utf8")
          .replace("script-src 'self'", "script-src 'self' https://cdn.apple-mapkit.com 'wasm-unsafe-eval'")
          .replace("img-src 'self' data:", `img-src 'self' data: blob: ${cdn}`)
          .replace("connect-src 'self'", `connect-src 'self' blob: ${cdn}; worker-src blob: ${cdn}; frame-src ${cdn}`);
        writeFileSync(path, headers);
      }
    },
    {
      name: "surf-verify-stylesheets",
      writeBundle(_, bundle) {
        // Apply the release checker to the final emitted CSS before an upload.
        for (const file of Object.values(bundle)) {
          if (file.type !== "asset" || !file.fileName.endsWith(".css")) continue;
          const css = typeof file.source === "string" ? file.source : new TextDecoder().decode(file.source);
          extractCssReferencePaths(css, "/" + file.fileName, "https://surf.invalid");
        }
      }
    },
    {
      name: "surf-build-identity",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "build.json",
          source: `${JSON.stringify(buildIdentity)}\n`
        });
      }
    }
  ],
  build: {
    outDir: "dist/client",
    emptyOutDir: true
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8787"
    }
  }
});
