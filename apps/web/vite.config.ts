import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { atlasHeaders } from "./src/coast/apple-headers.ts";
import maps from "./src/coast/mapkit-config.json" with { type: "json" };
import { resolveWebBuildIdentity } from "../../scripts/lib/build-identity.mjs";
import { extractCssReferencePaths } from "../../scripts/lib/static-assets-smoke.mjs";

const {
  sourceRevision,
  clientBuildDigest
} = resolveWebBuildIdentity();
const buildIdentity = { sourceRevision, clientBuildDigest };
const mapkit = {
  domain: process.env.SURF_MAPKIT_DOMAIN?.trim() || maps.domain,
  token: process.env.SURF_MAPKIT_TOKEN?.trim() || maps.token
};

export default defineConfig({
  define: {
    __SURF_MAPKIT_DOMAIN__: JSON.stringify(mapkit.domain),
    __SURF_MAPKIT_TOKEN__: JSON.stringify(mapkit.token)
  },
  plugins: [
    react(),
    {
      name: "surf-mapkit-headers",
      writeBundle({ dir }) {
        if (!dir) return;
        const path = resolve(dir, "_headers");
        const source = readFileSync(path, "utf8");
        const headers = atlasHeaders(source, mapkit);
        if (headers !== source) writeFileSync(path, headers);
      }
    },
    {
      name: "surf-verify-public-bundle",
      apply: "build",
      generateBundle(_, bundle) {
        for (const file of Object.values(bundle)) {
          if (file.type !== "chunk") continue;
          if (
            file.moduleIds.some((id) => /\/coast\/(?:Photos\.tsx|cowells-photos\.json)$/.test(id)) ||
            /\/api\/preview-|X-Surf-Photo|Past photos/.test(file.code)
          ) {
            this.error("Local preview code cannot be published");
          }
        }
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
