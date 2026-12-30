import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      // Keep this config beside no .dev.vars file so Worker tests remain
      // hermetic and never load local operator overrides.
      wrangler: { configPath: "./worker/test/wrangler.agent-test.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(
            resolve(import.meta.dirname, "../../packages/db/migrations")
          )
        }
      }
    }))
  ],
  test: {
    include: ["worker/**/*.workers.spec.ts"],
    fileParallelism: false,
    setupFiles: ["./worker/test/apply-agent-migrations.ts"]
  }
});
