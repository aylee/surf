import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { fileURLToPath } from "node:url";

import wrangler from "wrangler/package.json" with { type: "json" };

export const localWorkerArgs = [
  fileURLToPath(new URL(wrangler.bin.wrangler, import.meta.resolve("wrangler/package.json"))),
  "dev", "--local", "--port", "8787"
];

export function buildLocalWorkerArgs(argv = process.argv.slice(2)) {
  const persistIndex = argv.indexOf("--persist-to");
  if (persistIndex >= 0) {
    const target = argv[persistIndex + 1]?.trim();
    if (!target || target.startsWith("-")) {
      throw new Error("--persist-to requires a directory path");
    }
    return [...localWorkerArgs, "--persist-to", target];
  }
  return [...localWorkerArgs];
}

// workerd can miss CDIP’s issuing CA on macOS. Pass Miniflare the
// same roots as Node fetch for this local process only.
export async function withLocalRoots(run, env = process.env, platform = process.platform) {
  if (platform !== "darwin" || "NODE_EXTRA_CA_CERTS" in env ||
      "SSL_CERT_FILE" in env || "SSL_CERT_DIR" in env) return run(env);
  const dir = mkdtempDisposableSync(join(tmpdir(), "surf-certs-"));
  try {
    const file = join(dir.path, "roots.pem");
    writeFileSync(file, getCACertificates().join("\n") + "\n", { mode: 0o600, flag: "wx" });
    return await run({ ...env, NODE_EXTRA_CA_CERTS: file });
  } finally {
    dir.remove();
  }
}

if (import.meta.main) {
  process.exitCode = await withLocalRoots(async (env) => {
    const child = spawn(process.execPath, buildLocalWorkerArgs(), { env, stdio: "inherit" });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => child.kill(signal));
    }
    const [code] = await once(child, "exit");
    return code ?? 1;
  });
}
