import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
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
