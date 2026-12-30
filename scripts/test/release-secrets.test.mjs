import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertSafeChildProcessDebugEnvironment,
  createOuterSubprocessEnvironment,
  createProductionChildEnvironment,
  createReleaseLocalEnvironment,
  fingerprintProductionOperatorEnvironment,
  loadProductionOperatorEnvironment,
  optionalClientBuildEnvironment,
  requireProductionIngestToken,
  resolveProductionOperatorEnvironment,
  validateProductionOperatorEnvironment
} from "../lib/release-secrets.mjs";
import { prepareImmutableRelease } from "../lib/immutable-release.mjs";

test("operator environment rejects process-control injection, public/private aliasing, and validates ingest early", () => {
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
  for (const aliased of [
    {
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: "c".repeat(32)
    },
    {
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      SURF_INGEST_TOKEN: "i".repeat(32),
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: "i".repeat(32)
    },
    {
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: `Bearer_${"c".repeat(32)}`
    },
    {
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      SURF_INGEST_TOKEN: "ingest-token-12345678",
      SURF_MAPKIT_DOMAIN: "ingest-token-12345678.example",
      SURF_MAPKIT_TOKEN: "m".repeat(32)
    }
  ]) {
    assert.throws(
      () => validateProductionOperatorEnvironment(aliased),
      /public client-bundle inputs/
    );
  }
});

test("release child environments contain only bounded system and production keys", (t) => {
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
  const outer = createOuterSubprocessEnvironment({
    PATH: "/usr/bin:/bin",
    SSH_AUTH_SOCK: "/tmp/ssh.sock",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_strip",
    OP_CONNECT_TOKEN: "connect_strip",
    OP_SESSION_MY: "session_strip",
    OP_CONFIG_DIR: "/tmp/op",
    OP_RUN_NO_MASKING: "true",
    NODE_DEBUG: "http",
    NODE_OPTIONS: "--require=/tmp/bad.cjs"
  });
  assert.equal(outer.SSH_AUTH_SOCK, "/tmp/ssh.sock");
  assert.equal(outer.OP_SERVICE_ACCOUNT_TOKEN, undefined);
  assert.equal(outer.OP_CONNECT_TOKEN, undefined);
  assert.equal(outer.OP_SESSION_MY, undefined);
  assert.equal(outer.OP_CONFIG_DIR, undefined);
  assert.equal(outer.OP_RUN_NO_MASKING, undefined);
  assert.equal(outer.NODE_DEBUG, undefined);
  assert.equal(outer.NODE_OPTIONS, undefined);
  for (const dangerousDebug of ["child_process", "fs,child_process", "*", "child_*"]) {
    assert.throws(
      () => assertSafeChildProcessDebugEnvironment({ NODE_DEBUG: dangerousDebug }),
      /NODE_DEBUG enables child_process/
    );
  }

  // prepareImmutableRelease must route lock ps checks through the sanitized runner too.
  const prepRoot = realpathSync(mkdtempSync(join(tmpdir(), "surf-prep-ps-")));
  t.after(() => rmSync(prepRoot, { recursive: true, force: true }));
  const repoDir = join(prepRoot, "repo");
  mkdirSync(repoDir);
  const seenCalls = [];
  const fakeSha = "b".repeat(40);
  try {
    prepareImmutableRelease({
      repositoryPath: repoDir,
      releasesDirectory: join(prepRoot, "releases"),
      targetSha: fakeSha,
      install: false,
      run(file, args) {
        seenCalls.push({ file, args });
        if (file === "ps") return "Mon Dec 30 00:00:00 2026\n";
        throw new Error("stop-after-lock");
      }
    });
  } catch (error) {
    assert.match(error.message, /stop-after-lock/);
  }
  assert.ok(
    seenCalls.some((call) => call.file === "ps"),
    "prepareImmutableRelease should invoke ps via the injected sanitized runner"
  );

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

test("resolveProductionOperatorEnvironment skips 1Password for plain files and rejects disallowed or malformed refs early", () => {
  let called = false;
  const plain = resolveProductionOperatorEnvironment(
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      SURF_INGEST_TOKEN: "i".repeat(32)
    },
    {
      resolveOnePasswordReferences() {
        called = true;
        throw new Error("should not invoke op");
      }
    }
  );
  assert.equal(called, false);
  assert.equal(plain.CLOUDFLARE_API_TOKEN, "c".repeat(32));

  assert.throws(
    () =>
      resolveProductionOperatorEnvironment(
        {
          OP_ACCOUNT: "my.1password.com",
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          CLOUDFLARE_API_TOKEN: "c".repeat(32)
        },
        {
          resolveOnePasswordReferences() {
            called = true;
            return {};
          }
        }
      ),
    /OP_ACCOUNT is only supported/
  );
  assert.equal(called, false);

  for (const invalidInput of [
    {
      PATH: "op://Infra-Prod/surf/path",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "op://Infra-Prod/surf/account",
      CLOUDFLARE_API_TOKEN: "c".repeat(32)
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "c".repeat(32),
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: "op://Infra-Prod/surf/mapkit"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "OP://Infra-Prod/surf/token",
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: "OP://Infra-Prod/surf/mapkit"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "op://Infra-Prod/$ENV/token"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "op://Infra-Prod/only-two"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "prefix-op://Infra-Prod/surf/token"
    },
    {
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "prefix-OP://Infra-Prod/surf/token"
    },
    {
      OP_ACCOUNT: "--flag-injection",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
    }
  ]) {
    assert.throws(() =>
      resolveProductionOperatorEnvironment(invalidInput, {
        resolveOnePasswordReferences() {
          called = true;
          return {};
        }
      })
    );
  }
  assert.equal(called, false);
});

test("resolveProductionOperatorEnvironment resolves op:// server secrets via bounded op run subprocess", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "surf-fake-op-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeOp = join(dir, "op");
  writeFileSync(
    fakeOp,
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (args[0] !== "run" || args[1] !== "--no-masking") {
  process.stderr.write("unexpected args: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}
if (process.env.OP_SERVICE_ACCOUNT_TOKEN || process.env.NODE_OPTIONS || process.env.CLOUDFLARE_API_KEY) {
  process.stderr.write("ambient secret leaked into op env\\n");
  process.exit(3);
}
const sepIndex = args.indexOf("--");
if (sepIndex === -1) process.exit(4);
const accountIndex = args.indexOf("--account");
const expectedAccount = accountIndex === -1 ? null : args[accountIndex + 1];
const childEnv = { ...process.env };
for (const [key, value] of Object.entries(childEnv)) {
  if (key.startsWith("SURF_OP_REF_") && value === "OP://Infra-Prod/surf/cf-token") {
    childEnv[key] = expectedAccount === "my.1password.com"
      ? "cf-resolved-token-with-quotes-\\"1234567890"
      : "wrong-account-token";
  } else if (key.startsWith("SURF_OP_REF_") && value === "op://Infra-Prod/surf/ingest") {
    childEnv[key] = "ingest-resolved-token-9876543210";
  }
}
const child = spawnSync(args[sepIndex + 1], args.slice(sepIndex + 2), {
  env: childEnv,
  stdio: "inherit"
});
process.exit(child.status ?? 1);
`
  );
  chmodSync(fakeOp, 0o755);

  const resolved = resolveProductionOperatorEnvironment(
    {
      OP_ACCOUNT: "my.1password.com",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CLOUDFLARE_API_TOKEN: "OP://Infra-Prod/surf/cf-token",
      SURF_INGEST_TOKEN: "op://Infra-Prod/surf/ingest",
      SURF_MAPKIT_DOMAIN: "surf.example",
      SURF_MAPKIT_TOKEN: "public-mapkit-token-literal-12345678"
    },
    {
      opExecutable: fakeOp,
      systemEnvironment: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OP_SERVICE_ACCOUNT_TOKEN: "ops_should_never_pass",
        NODE_OPTIONS: "--require=/tmp/bad.cjs",
        CLOUDFLARE_API_KEY: "ambient-cf-key"
      }
    }
  );
  assert.equal(resolved.CLOUDFLARE_ACCOUNT_ID, "a".repeat(32));
  assert.equal(
    resolved.CLOUDFLARE_API_TOKEN,
    'cf-resolved-token-with-quotes-"1234567890'
  );
  assert.equal(resolved.SURF_INGEST_TOKEN, "ingest-resolved-token-9876543210");
  assert.equal(resolved.SURF_MAPKIT_DOMAIN, "surf.example");
  assert.equal(resolved.SURF_MAPKIT_TOKEN, "public-mapkit-token-literal-12345678");
  assert.equal("OP_ACCOUNT" in resolved, false);

  const child = createProductionChildEnvironment({
    systemEnvironment: { PATH: "/usr/bin:/bin", HOME: "/Users/test" },
    operatorEnvironment: resolved,
    baseUrl: "https://surf.example"
  });
  assert.equal(child.CLOUDFLARE_API_TOKEN, resolved.CLOUDFLARE_API_TOKEN);
  assert.equal("OP_ACCOUNT" in child, false);
});

test("resolveProductionOperatorEnvironment enforces SIGKILL timeout, catches residual refs, and suppresses direct stdout/stderr leakage", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "surf-fail-op-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.throws(
    () =>
      resolveProductionOperatorEnvironment(
        {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
        },
        {
          opExecutable: join(dir, "missing-op"),
          systemEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME }
        }
      ),
    /1Password CLI \(op\) is required/
  );

  const leakingFailOp = join(dir, "fail-op");
  writeFileSync(
    leakingFailOp,
    `#!/usr/bin/env node
process.stdout.write("SUPER_SECRET_SHOULD_NEVER_LEAK_1234567890");
process.stderr.write("[ERROR] authorization dismissed by user: SUPER_SECRET_STDERR_9876543210\\n");
process.exit(1);
`
  );
  chmodSync(leakingFailOp, 0o755);

  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { resolveProductionOperatorEnvironment } from ${JSON.stringify(new URL("../lib/release-secrets.mjs", import.meta.url).href)};
try {
  resolveProductionOperatorEnvironment(
    { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32), CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token" },
    { opExecutable: ${JSON.stringify(leakingFailOp)}, systemEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME } }
  );
  process.exit(99);
} catch (error) {
  process.stderr.write("MSG:" + error.message + "\\n");
}`
    ],
    { encoding: "utf8" }
  );
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout, "");
  assert.match(probe.stderr, /biometric authorization was canceled/);
  assert.equal(probe.stderr.includes("SUPER_SECRET_SHOULD_NEVER_LEAK"), false);
  assert.equal(probe.stderr.includes("SUPER_SECRET_STDERR"), false);

  const malformedSuccessOp = join(dir, "malformed-op");
  writeFileSync(
    malformedSuccessOp,
    `#!/usr/bin/env node
process.stdout.write("NOT_JSON_SUPER_SECRET_VALUE_1234567890");
process.exit(0);
`
  );
  chmodSync(malformedSuccessOp, 0o755);
  assert.throws(
    () =>
      resolveProductionOperatorEnvironment(
        {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
        },
        {
          opExecutable: malformedSuccessOp,
          systemEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME }
        }
      ),
    (error) => {
      assert.match(error.message, /unreadable payload/);
      assert.equal(error.message.includes("SUPER_SECRET_VALUE"), false);
      return true;
    }
  );

  const sigtermIgnoringOp = join(dir, "hang-op");
  writeFileSync(
    sigtermIgnoringOp,
    `#!/usr/bin/env node
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 5000);
`
  );
  chmodSync(sigtermIgnoringOp, 0o755);
  const start = Date.now();
  assert.throws(
    () =>
      resolveProductionOperatorEnvironment(
        {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
        },
        {
          opExecutable: sigtermIgnoringOp,
          systemEnvironment: { PATH: process.env.PATH, HOME: process.env.HOME },
          timeoutMs: 150
        }
      ),
    /timed out/
  );
  assert.ok(Date.now() - start < 2000, "SIGKILL timeout should terminate promptly");

  for (const unresolvedValue of [
    "op://Infra-Prod/surf/token",
    "OP://Infra-Prod/surf/token",
    "prefix-op://Infra-Prod/surf/token"
  ]) {
    assert.throws(
      () =>
        resolveProductionOperatorEnvironment(
          {
            CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
            CLOUDFLARE_API_TOKEN: "op://Infra-Prod/surf/token"
          },
          {
            resolveOnePasswordReferences() {
              return { CLOUDFLARE_API_TOKEN: unresolvedValue };
            }
          }
        ),
      /unresolved or embedded op:\/\/ reference/
    );
  }
});

test("loadProductionOperatorEnvironment binds prepared receipts to resolved 1Password credentials while preserving plaintext digests", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "surf-op-fp-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const plainFile = join(dir, "plain.env");
  const plainContents = `CLOUDFLARE_ACCOUNT_ID=${"a".repeat(32)}\nCLOUDFLARE_API_TOKEN=${"c".repeat(32)}\n`;
  writeFileSync(plainFile, plainContents, { mode: 0o600 });
  chmodSync(plainFile, 0o600);
  const expectedPlainSha = createHash("sha256").update(plainContents).digest("hex");
  const loadedPlain = loadProductionOperatorEnvironment(plainFile);
  assert.equal(loadedPlain.usedOnePassword, false);
  assert.equal(loadedPlain.fileSha256, expectedPlainSha);
  assert.equal(loadedPlain.fingerprint, expectedPlainSha);

  const opFile = join(dir, "op.env");
  writeFileSync(
    opFile,
    `CLOUDFLARE_ACCOUNT_ID=${"a".repeat(32)}\nCLOUDFLARE_API_TOKEN=op://Infra-Prod/surf/token\n`,
    { mode: 0o600 }
  );
  chmodSync(opFile, 0o600);
  const first = loadProductionOperatorEnvironment(opFile, {
    resolveOnePasswordReferences: () => ({ CLOUDFLARE_API_TOKEN: "1".repeat(32) })
  });
  const second = loadProductionOperatorEnvironment(opFile, {
    resolveOnePasswordReferences: () => ({ CLOUDFLARE_API_TOKEN: "2".repeat(32) })
  });
  assert.equal(first.usedOnePassword, true);
  assert.equal(first.fileSha256, second.fileSha256);
  assert.notEqual(first.fingerprint, first.fileSha256);
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(
    first.fingerprint,
    fingerprintProductionOperatorEnvironment({
      fileSha256: first.fileSha256,
      operatorEnvironment: first.operatorEnvironment,
      usedOnePassword: true
    })
  );
});
