// Layer boundaries that used to be prose. Each rule says why it exists,
// because the failure message is the only documentation a contributor needs.

import { architectureSyntax } from "../../apps/web/scripts/architecture-syntax.mjs";

const modelModules = [
  /(?:^|\/)(?:narrative|analysis|agents)(?:\/|$)/,
  /(?:^|\/)brief(?:\/(?:index|brief|gemini|generator))?(?:\.[cm]?[jt]sx?)?$/,
  /^@surf\/narrative-contracts(?:\/|$)/,
  /^(?:ai|openai|@ai-sdk\/.+|@google\/genai|@anthropic-ai\/.+)$/
];

export const architectureRules = [
  {
    id: "forecast-numbers-stay-deterministic",
    why:
      "Wave, tide, wind, condition, confidence and score values are computed, never generated. " +
      "Language-model code may read forecast facts; forecast code may not import it.",
    // Everything is forecast code unless it is listed here, so a new file is
    // covered the day it is added.
    files:
      /^(?:packages\/(?!narrative-contracts\/)[^/]+\/src\/|apps\/web\/src\/|apps\/web\/worker\/(?!(?:agents|analysis|brief|narrative|test)\/|index\.ts$))/,
    allowImports: [
      // The queue only asks whether the optional narrative path is switched on.
      "../narrative/config",
      // npm's MCP transport, not a model.
      "agents/mcp/server"
    ],
    imports: modelModules
  },
  {
    id: "forecast-core-is-pure",
    why:
      "Scoring must replay identically from stored inputs. Pass the time in; do not read the clock, " +
      "random numbers or the network.",
    files: /^packages\/forecast-core\/src\//,
    rejectAmbient: true
  },
  {
    id: "feeds-are-free-and-public",
    why:
      "Forecasts must work for a self-hoster with no paid account, so adapters read only public-agency feeds. " +
      "A new host is an architecture decision: add it here in the same change that explains it.",
    files: /^apps\/web\/worker\/adapters\//,
    text: [
      // The public PacIOOS ERDDAP serves NOAA regional chart extracts.
      // Approve only the two fixed CSV products. No API key or heavy decoder.
      /\bhttps?:\/\/(?!pae-paha\.pacioos\.hawaii\.edu\/erddap\/griddap\/(?:ww3_global|ncep_global)\.csv["'`])(?!(?:[a-z0-9-]+\.)*(?:noaa\.gov|weather\.gov|cdip\.ucsd\.edu)(?=[\/"'`]))(?!github\.com\/aylee\/surf)[^\s"'`]+/i,
      /\b(?:api[_-]?key|access[_-]?token|authorization)\b/i
    ]
  },
  {
    id: "freshness-is-declared-once",
    why:
      "A cadence or grace value belongs in a named *_CADENCE_MINUTES or *_GRACE_MINUTES constant, and only " +
      "freshnessVerdict() turns an age into a status. Inline numbers let two screens disagree.",
    files: /^(?:apps\/web\/(?:worker|src)|packages\/[^/]+\/src)\//,
    text: [
      /(?<![.\w])(?:expectedCadenceMinutes|graceMinutes)[ \t]*:[ \t]*\d/,
      /\b\w*(?:[aA]ge|[fF]reshness)\w*\s*[<>]=?\s*\d+\s*\?\s*["'](?:fresh|aging|late|stale)["']/
    ]
  }
];

const heavyDecoderPattern = /(?:^|[/_-])(?:grib2?|netcdf|netcdfjs|eccodes|hdf5|h5wasm|jsfive)(?:$|[/_-])/i;

export function manifestFailures(path, manifest) {
  const failures = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, version] of Object.entries(manifest[section] ?? {})) {
      const target = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version)?.[1];
      if (heavyDecoderPattern.test(name) || (target && heavyDecoderPattern.test(target))) {
        failures.push(
          `${path}: ${section}.${name} decodes GRIB/netCDF/HDF5. That work belongs in services/extractor (Python); ` +
            "it exceeds a Worker's CPU and memory limits."
        );
      }
    }
  }
  return failures;
}

function withoutComments(source) {
  // Keep line numbers stable so a failure points at the right place.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

export function isCheckedSource(path) {
  return /\.(?:ts|tsx|mts|mjs)$/.test(path) && !/\.(?:test|spec)\.|\.d\.|\/tests?\/|-fixtures?\.|test-helpers/.test(path);
}

export function architectureFailures(path, source) {
  if (!isCheckedSource(path)) return [];
  const failures = [];
  const code = withoutComments(source);
  const lineOf = (index, text = code) => text.slice(0, index).split("\n").length;
  let syntax;
  for (const rule of architectureRules) {
    if (!rule.files.test(path)) continue;
    if (rule.imports || rule.rejectAmbient) syntax ??= architectureSyntax(path, source);
    if (rule.rejectAmbient) {
      for (const { start, end } of syntax.ambient) {
        failures.push(`${path}:${lineOf(start, source)} has "${source.slice(start, end)}" [${rule.id}] ${rule.why}`);
      }
    }
    if (rule.imports) {
      for (const { id: specifier, start } of syntax.imports) {
        if (rule.allowImports?.includes(specifier)) continue;
        if (rule.imports.some((pattern) => pattern.test(specifier))) {
          failures.push(`${path}:${lineOf(start, source)} imports ${specifier} [${rule.id}] ${rule.why}`);
        }
      }
    }
    for (const pattern of rule.text ?? []) {
      const match = pattern.exec(code);
      if (match) {
        failures.push(`${path}:${lineOf(match.index)} has "${match[0].trim()}" [${rule.id}] ${rule.why}`);
      }
    }
  }
  return failures;
}
