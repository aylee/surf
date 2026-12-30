import assert from "node:assert/strict";
import test from "node:test";
import {
  createProductionChildEnvironment,
  createReleaseLocalEnvironment,
  optionalClientBuildEnvironment,
  requireProductionIngestToken,
  validateProductionOperatorEnvironment
} from "../lib/release-secrets.mjs";

test("operator environment rejects process-control injection and validates ingest early", () => {
  const valid = validateProductionOperatorEnvironment({
    CLOUDFLARE_API_TOKEN: "c".repeat(32),
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    SURF_INGEST_TOKEN: "i".repeat(32)
  });
  assert.equal(requireProductionIngestToken(valid), "i".repeat(32));
  for (const key of ["PATH", "HOME", "NODE_OPTIONS", "PNPM_HOME"]) {
    assert.throws(
      () =>
        validateProductionOperatorEnvironment({
          CLOUDFLARE_API_TOKEN: "c".repeat(32),
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          [key]: "/tmp/attacker"
        }),
      /unsupported setting/
    );
  }
  assert.throws(
    () =>
      requireProductionIngestToken(
        validateProductionOperatorEnvironment({
          CLOUDFLARE_API_TOKEN: "c".repeat(32),
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32)
        })
      ),
    /SURF_INGEST_TOKEN/
  );
  assert.throws(
    () =>
      validateProductionOperatorEnvironment({
        CLOUDFLARE_API_TOKEN: "c".repeat(32)
      }),
    /CLOUDFLARE_ACCOUNT_ID/
  );
});

test("release child environments contain only bounded system and production keys", () => {
  const system = {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/test",
    NODE_OPTIONS: "--require=/tmp/attack.cjs",
    CLOUDFLARE_API_KEY: "ambient-key",
    CLOUDFLARE_ACCOUNT_ID: "f".repeat(32),
    WRANGLER_CONFIG: "/tmp/wrong.jsonc"
  };
  assert.deepEqual(createReleaseLocalEnvironment(system), {
    HOME: "/Users/test",
    PATH: "/usr/bin:/bin"
  });
  const child = createProductionChildEnvironment({
    systemEnvironment: system,
    operatorEnvironment: {
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      SURF_INGEST_TOKEN: "i".repeat(32)
    },
    baseUrl: "https://surf.example"
  });
  assert.equal(child.CLOUDFLARE_ACCOUNT_ID, "a".repeat(32));
  assert.equal(child.CLOUDFLARE_API_TOKEN, "c".repeat(32));
  assert.equal(child.SURF_INGEST_TOKEN, undefined);
  assert.equal(child.NODE_OPTIONS, undefined);
  assert.equal(child.CLOUDFLARE_API_KEY, undefined);
  assert.equal(child.WRANGLER_CONFIG, undefined);

  const withMapkit = validateProductionOperatorEnvironment({
    CLOUDFLARE_API_TOKEN: "c".repeat(32),
    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    SURF_MAPKIT_DOMAIN: "surf.example",
    SURF_MAPKIT_TOKEN: "m".repeat(32)
  });
  assert.deepEqual(optionalClientBuildEnvironment(withMapkit), {
    SURF_MAPKIT_DOMAIN: "surf.example",
    SURF_MAPKIT_TOKEN: "m".repeat(32)
  });
  const childWithMapkit = createProductionChildEnvironment({
    systemEnvironment: system,
    operatorEnvironment: withMapkit,
    baseUrl: "https://surf.example"
  });
  assert.equal(childWithMapkit.SURF_MAPKIT_DOMAIN, undefined);
  assert.equal(childWithMapkit.SURF_MAPKIT_TOKEN, undefined);
  assert.throws(
    () =>
      validateProductionOperatorEnvironment({
        CLOUDFLARE_API_TOKEN: "c".repeat(32),
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        SURF_MAPKIT_DOMAIN: "surf.example"
      }),
    /must both be set or both be omitted/
  );
  assert.throws(
    () =>
      validateProductionOperatorEnvironment({
        CLOUDFLARE_API_TOKEN: "c".repeat(32),
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        SURF_MAPKIT_DOMAIN: "https://surf.example",
        SURF_MAPKIT_TOKEN: "m".repeat(32)
      }),
    /exact lowercase hostname/
  );
});
