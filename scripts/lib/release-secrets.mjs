import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseStrictDotenv } from "./strict-env-file.mjs";
import { readVerifiedFileSnapshot } from "./verified-file-snapshot.mjs";

const OPERATOR_ENVIRONMENT_KEYS = Object.freeze([
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "SURF_INGEST_TOKEN",
  "SURF_MAPKIT_DOMAIN",
  "SURF_MAPKIT_TOKEN"
]);
const ONE_PASSWORD_ALLOWED_KEYS = Object.freeze([
  "CLOUDFLARE_API_TOKEN",
  "SURF_INGEST_TOKEN"
]);
const OPERATOR_METADATA_KEYS = Object.freeze(["OP_ACCOUNT"]);
const OP_REFERENCE_PREFIX_PATTERN = /^op:\/\//i;
const OP_REFERENCE_EMBEDDED_PATTERN = /op:\/\//i;
const OP_REFERENCE_PATTERN = /^op:\/\/[^/]+\/[^/]+(?:\/[^/]+){1,2}$/i;
const OP_ENV_REF_PREFIX = "SURF_OP_REF_";
const OP_RESOLVE_TIMEOUT_MS = 120_000;
const MAX_OPERATOR_ENVIRONMENT_BYTES = 1024 * 1024;
const OP_RESOLVE_HELPER_SCRIPT = [
  "const keys = JSON.parse(process.argv[1]);",
  "const resolved = Object.create(null);",
  "for (const key of keys) {",
  `  const value = process.env[${JSON.stringify(OP_ENV_REF_PREFIX)} + key];`,
  "  resolved[key] = typeof value === 'string' ? value : null;",
  "}",
  "process.stdout.write(JSON.stringify(resolved));"
].join("\n");
const MAPKIT_DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RELEASE_SYSTEM_ENVIRONMENT_KEYS = Object.freeze([
  "COREPACK_HOME",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOGNAME",
  "NVM_BIN",
  "NVM_DIR",
  "PATH",
  "PNPM_HOME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "USER",
  "VOLTA_HOME",
  "XDG_CACHE_HOME"
]);

function exactToken(value, label, minimumLength) {
  if (
    typeof value !== "string" ||
    value.length < minimumLength ||
    value !== value.trim() ||
    /[\x00-\x1f\x7f]/.test(value) ||
    /replace|placeholder/i.test(value)
  ) {
    throw new Error(`${label} must be a non-placeholder token without whitespace`);
  }
  return value;
}

export function validateProductionOperatorEnvironment(values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error("Production operator environment must be an object");
  }
  const unknown = Object.keys(values).filter(
    (key) => !OPERATOR_ENVIRONMENT_KEYS.includes(key)
  );
  if (unknown.length > 0) {
    throw new Error(
      `Production operator environment contains unsupported setting ${unknown[0]}`
    );
  }
  const normalized = {
    CLOUDFLARE_API_TOKEN: exactToken(
      values.CLOUDFLARE_API_TOKEN,
      "CLOUDFLARE_API_TOKEN",
      16
    )
  };
  if (!/^[0-9a-f]{32}$/i.test(values.CLOUDFLARE_ACCOUNT_ID ?? "")) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be an exact 32-character ID");
  }
  normalized.CLOUDFLARE_ACCOUNT_ID = values.CLOUDFLARE_ACCOUNT_ID;
  if (values.SURF_INGEST_TOKEN !== undefined) {
    normalized.SURF_INGEST_TOKEN = exactToken(
      values.SURF_INGEST_TOKEN,
      "SURF_INGEST_TOKEN",
      16
    );
  }
  const hasMapkitDomain = values.SURF_MAPKIT_DOMAIN !== undefined;
  const hasMapkitToken = values.SURF_MAPKIT_TOKEN !== undefined;
  if (hasMapkitDomain !== hasMapkitToken) {
    throw new Error(
      "SURF_MAPKIT_DOMAIN and SURF_MAPKIT_TOKEN must both be set or both be omitted"
    );
  }
  if (hasMapkitDomain) {
    const domain = values.SURF_MAPKIT_DOMAIN;
    if (
      typeof domain !== "string" ||
      domain.length === 0 ||
      domain.length > 253 ||
      domain !== domain.trim() ||
      !domain.split(".").every((label) => MAPKIT_DOMAIN_LABEL.test(label))
    ) {
      throw new Error(
        "SURF_MAPKIT_DOMAIN must be an exact lowercase hostname without a scheme or port"
      );
    }
    normalized.SURF_MAPKIT_DOMAIN = domain;
    normalized.SURF_MAPKIT_TOKEN = exactToken(
      values.SURF_MAPKIT_TOKEN,
      "SURF_MAPKIT_TOKEN",
      16
    );
    const privateCredentials = [
      normalized.CLOUDFLARE_API_TOKEN,
      ...(normalized.SURF_INGEST_TOKEN !== undefined
        ? [normalized.SURF_INGEST_TOKEN]
        : [])
    ];
    for (const secret of privateCredentials) {
      if (
        normalized.SURF_MAPKIT_TOKEN.includes(secret) ||
        normalized.SURF_MAPKIT_DOMAIN.includes(secret) ||
        normalized.SURF_MAPKIT_TOKEN.toLowerCase().includes(secret.toLowerCase()) ||
        normalized.SURF_MAPKIT_DOMAIN.toLowerCase().includes(secret.toLowerCase())
      ) {
        throw new Error(
          "SURF_MAPKIT_DOMAIN and SURF_MAPKIT_TOKEN are public client-bundle inputs and must not contain a private server credential"
        );
      }
    }
  }
  return Object.freeze(normalized);
}

export function optionalClientBuildEnvironment(operatorEnvironment) {
  if (
    operatorEnvironment?.SURF_MAPKIT_DOMAIN &&
    operatorEnvironment?.SURF_MAPKIT_TOKEN
  ) {
    return Object.freeze({
      SURF_MAPKIT_DOMAIN: operatorEnvironment.SURF_MAPKIT_DOMAIN,
      SURF_MAPKIT_TOKEN: operatorEnvironment.SURF_MAPKIT_TOKEN
    });
  }
  return Object.freeze({});
}

export function createReleaseLocalEnvironment(
  systemEnvironment = process.env
) {
  if (
    !systemEnvironment ||
    typeof systemEnvironment !== "object" ||
    Array.isArray(systemEnvironment)
  ) {
    throw new Error("Release system environment must be an object");
  }
  const environment = {};
  for (const key of RELEASE_SYSTEM_ENVIRONMENT_KEYS) {
    const value = systemEnvironment[key];
    if (typeof value === "string" && value.length > 0) environment[key] = value;
  }
  if (typeof environment.PATH !== "string" || environment.PATH.length === 0) {
    throw new Error("Release system environment requires PATH");
  }
  return Object.freeze(environment);
}

export function createProductionChildEnvironment({
  systemEnvironment = process.env,
  operatorEnvironment,
  baseUrl
}) {
  const local = createReleaseLocalEnvironment(systemEnvironment);
  const operator = validateProductionOperatorEnvironment(operatorEnvironment);
  if (
    typeof baseUrl !== "string" ||
    !/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(baseUrl)
  ) {
    throw new Error("Production child environment requires an HTTPS base origin");
  }
  return Object.freeze({
    ...local,
    CLOUDFLARE_ACCOUNT_ID: operator.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: operator.CLOUDFLARE_API_TOKEN,
    SURF_BASE_URL: baseUrl,
    WRANGLER_SEND_METRICS: "false"
  });
}

export function requireProductionIngestToken(environment) {
  return exactToken(
    environment?.SURF_INGEST_TOKEN,
    "SURF_INGEST_TOKEN",
    16
  );
}

function validateOnePasswordReference(value, label) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    /[\x00-\x1f\x7f]/.test(value) ||
    value.includes("$") ||
    !OP_REFERENCE_PATTERN.test(value)
  ) {
    throw new Error(
      `${label} must be a valid op://vault/item/field reference without control characters or $ expansion`
    );
  }
  return value;
}

function validateOnePasswordAccount(account) {
  if (
    typeof account !== "string" ||
    account.length === 0 ||
    account.length > 253 ||
    account !== account.trim() ||
    /[\s\x00-\x1f\x7f]/.test(account) ||
    account.startsWith("-") ||
    OP_REFERENCE_EMBEDDED_PATTERN.test(account)
  ) {
    throw new Error(
      "OP_ACCOUNT must be a non-empty 1Password account shorthand, domain, or ID without whitespace"
    );
  }
  return account;
}

function classifyOnePasswordFailure(stderr) {
  if (typeof stderr !== "string" || stderr.length === 0) return null;
  const lower = stderr.toLowerCase();
  if (lower.includes("not signed in") || lower.includes("sign in")) {
    return "1Password CLI is not signed in";
  }
  if (lower.includes("canceled") || lower.includes("cancelled") || lower.includes("dismissed")) {
    return "1Password biometric authorization was canceled";
  }
  if (lower.includes("account") && lower.includes("not found")) {
    return "configured OP_ACCOUNT was not found";
  }
  if (lower.includes("vault") && lower.includes("not found")) {
    return "referenced 1Password vault was not found";
  }
  if (lower.includes("isn't an item") || (lower.includes("item") && lower.includes("not found"))) {
    return "referenced 1Password item was not found";
  }
  if (lower.includes("field") && lower.includes("not found")) {
    return "referenced 1Password field was not found";
  }
  return null;
}

function createOnePasswordChildEnvironment(systemEnvironment, references) {
  const local = createReleaseLocalEnvironment(systemEnvironment);
  const environment = {};
  for (const [key, value] of Object.entries(local)) {
    if (OP_REFERENCE_EMBEDDED_PATTERN.test(value)) {
      if (key === "PATH" || key === "HOME") {
        throw new Error(`Release system ${key} must not contain op:// references`);
      }
      continue;
    }
    environment[key] = value;
  }
  for (const [key, reference] of Object.entries(references)) {
    environment[`${OP_ENV_REF_PREFIX}${key}`] = reference;
  }
  return environment;
}

function defaultResolveOnePasswordReferences({
  references,
  account,
  systemEnvironment,
  opExecutable = "op",
  nodeExecutable = process.execPath,
  timeoutMs = OP_RESOLVE_TIMEOUT_MS
}) {
  assertSafeChildProcessDebugEnvironment(systemEnvironment);
  const keys = Object.keys(references);
  const args = ["run", "--no-masking"];
  if (account !== undefined) args.push("--account", account);
  args.push("--", nodeExecutable, "-e", OP_RESOLVE_HELPER_SCRIPT, JSON.stringify(keys));
  const result = spawnSync(opExecutable, args, {
    env: createOnePasswordChildEnvironment(systemEnvironment, references),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1024 * 1024,
    timeout: timeoutMs,
    killSignal: "SIGKILL"
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(
        "1Password CLI (op) is required to resolve op:// references in the production operator environment"
      );
    }
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(
        "1Password CLI (op) timed out while resolving production operator environment references"
      );
    }
    throw new Error(
      `1Password CLI (op) could not be launched (${result.error.code ?? "error"})`
    );
  }
  if (result.status !== 0) {
    const detail = classifyOnePasswordFailure(result.stderr);
    const reason = detail
      ? `: ${detail}`
      : ` (exit ${result.status ?? result.signal ?? "error"})`;
    throw new Error(
      `1Password CLI (op) failed to resolve production operator environment references${reason}; ensure 1Password Desktop is unlocked and CLI integration is enabled`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      "1Password CLI (op) returned an unreadable payload while resolving production operator environment references"
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      "1Password CLI (op) returned an invalid payload while resolving production operator environment references"
    );
  }
  const resolved = {};
  for (const key of keys) {
    if (!Object.hasOwn(parsed, key) || typeof parsed[key] !== "string") {
      throw new Error(
        `1Password CLI (op) did not resolve ${key} from the production operator environment`
      );
    }
    resolved[key] = parsed[key];
  }
  return resolved;
}

export function assertSafeChildProcessDebugEnvironment(
  systemEnvironment = process.env
) {
  const nodeDebug = systemEnvironment?.NODE_DEBUG;
  if (typeof nodeDebug !== "string" || nodeDebug.trim().length === 0) return;
  for (const token of nodeDebug.split(",")) {
    const normalized = token.trim().toLowerCase();
    if (
      normalized === "*" ||
      normalized === "child_process" ||
      normalized.startsWith("child_process") ||
      (normalized.includes("*") &&
        new RegExp(`^${normalized.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`).test(
          "child_process"
        ))
    ) {
      throw new Error(
        "Refusing production release while NODE_DEBUG enables child_process logging (would expose subprocess environments on stderr)"
      );
    }
  }
}

export function createOuterSubprocessEnvironment(systemEnvironment = process.env) {
  if (
    !systemEnvironment ||
    typeof systemEnvironment !== "object" ||
    Array.isArray(systemEnvironment)
  ) {
    throw new Error("Outer subprocess environment must be an object");
  }
  assertSafeChildProcessDebugEnvironment(systemEnvironment);
  const sanitized = {};
  for (const [key, value] of Object.entries(systemEnvironment)) {
    if (typeof value !== "string") continue;
    if (
      key === "NODE_DEBUG" ||
      key === "NODE_OPTIONS" ||
      key.startsWith("OP_")
    ) {
      continue;
    }
    sanitized[key] = value;
  }
  return Object.freeze(sanitized);
}

export function fingerprintProductionOperatorEnvironment({
  fileSha256,
  operatorEnvironment,
  usedOnePassword
}) {
  if (typeof fileSha256 !== "string" || !/^[0-9a-f]{64}$/.test(fileSha256)) {
    throw new Error("Operator environment fileSha256 must be a 64-character hex digest");
  }
  const validated = validateProductionOperatorEnvironment(operatorEnvironment);
  if (!usedOnePassword) return fileSha256;
  const canonicalEntries = OPERATOR_ENVIRONMENT_KEYS.filter(
    (key) => validated[key] !== undefined
  ).map((key) => [key, validated[key]]);
  return createHash("sha256")
    .update("surf-operator-env-resolved-v1\0")
    .update(fileSha256)
    .update("\0")
    .update(JSON.stringify(canonicalEntries))
    .digest("hex");
}

function resolveProductionOperatorEnvironmentWithMetadata(rawValues, options = {}) {
  if (!rawValues || typeof rawValues !== "object" || Array.isArray(rawValues)) {
    throw new Error("Production operator environment must be an object");
  }
  const unknown = Object.keys(rawValues).filter(
    (key) =>
      !OPERATOR_ENVIRONMENT_KEYS.includes(key) &&
      !OPERATOR_METADATA_KEYS.includes(key)
  );
  if (unknown.length > 0) {
    throw new Error(
      `Production operator environment contains unsupported setting ${unknown[0]}`
    );
  }
  const references = {};
  const plainValues = {};
  for (const key of OPERATOR_ENVIRONMENT_KEYS) {
    if (!Object.hasOwn(rawValues, key) || rawValues[key] === undefined) continue;
    const value = rawValues[key];
    if (typeof value !== "string") {
      throw new Error(`${key} must be a string`);
    }
    if (OP_REFERENCE_PREFIX_PATTERN.test(value)) {
      if (!ONE_PASSWORD_ALLOWED_KEYS.includes(key)) {
        throw new Error(
          `${key} does not support op:// references; keep account IDs and public client-bundle MapKit settings literal`
        );
      }
      references[key] = validateOnePasswordReference(value, key);
    } else {
      if (OP_REFERENCE_EMBEDDED_PATTERN.test(value)) {
        throw new Error(
          `${key} must not contain op:// inside a plain value`
        );
      }
      plainValues[key] = value;
    }
  }
  const opKeys = Object.keys(references);
  if (opKeys.length === 0) {
    if (rawValues.OP_ACCOUNT !== undefined) {
      throw new Error(
        "OP_ACCOUNT is only supported when at least one op:// reference is configured"
      );
    }
    return {
      operatorEnvironment: validateProductionOperatorEnvironment(plainValues),
      usedOnePassword: false
    };
  }
  const account =
    rawValues.OP_ACCOUNT !== undefined
      ? validateOnePasswordAccount(rawValues.OP_ACCOUNT)
      : undefined;
  const resolveReferences =
    options.resolveOnePasswordReferences ?? defaultResolveOnePasswordReferences;
  const resolved = resolveReferences({
    references: Object.freeze({ ...references }),
    account,
    systemEnvironment: options.systemEnvironment ?? process.env,
    opExecutable: options.opExecutable,
    nodeExecutable: options.nodeExecutable,
    timeoutMs: options.timeoutMs
  });
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
    throw new Error(
      "1Password resolver must return an object of resolved operator environment values"
    );
  }
  const merged = { ...plainValues };
  for (const key of opKeys) {
    if (!Object.hasOwn(resolved, key) || typeof resolved[key] !== "string") {
      throw new Error(`1Password resolver did not return a string value for ${key}`);
    }
    if (OP_REFERENCE_EMBEDDED_PATTERN.test(resolved[key])) {
      throw new Error(
        `${key} remained an unresolved or embedded op:// reference after 1Password resolution`
      );
    }
    merged[key] = resolved[key];
  }
  return {
    operatorEnvironment: validateProductionOperatorEnvironment(merged),
    usedOnePassword: true
  };
}

export function resolveProductionOperatorEnvironment(rawValues, options = {}) {
  return resolveProductionOperatorEnvironmentWithMetadata(rawValues, options)
    .operatorEnvironment;
}

export function loadProductionOperatorEnvironment(path, options = {}) {
  const snapshot = readVerifiedFileSnapshot(path, {
    label: "Production operator environment",
    maximumBytes: MAX_OPERATOR_ENVIRONMENT_BYTES,
    requireMode0600: true,
    requireCanonical: true
  });
  const fileSha256 = createHash("sha256")
    .update(snapshot.contents)
    .digest("hex");
  const rawValues = parseStrictDotenv(
    snapshot.contents.toString("utf8"),
    "Production operator environment"
  );
  const { operatorEnvironment, usedOnePassword } =
    resolveProductionOperatorEnvironmentWithMetadata(rawValues, options);
  const fingerprint = fingerprintProductionOperatorEnvironment({
    fileSha256,
    operatorEnvironment,
    usedOnePassword
  });
  return Object.freeze({
    operatorEnvironment,
    fileSha256,
    fingerprint,
    usedOnePassword
  });
}
