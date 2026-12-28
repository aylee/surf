import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { atlasHeaders } from "./apple-headers";

const source = readFileSync(new URL("../../public/_headers", import.meta.url), "utf8");
const token = "synthetic-browser-credential";
const domain = "break-1.example.org";

describe("Apple Maps build policy", () => {
  it("keeps the bundled map policy unchanged without both opt-in values", () => {
    for (const config of [
      { token: "", domain: "" },
      { token: " ", domain },
      { token, domain: "" },
    ])
      expect(atlasHeaders(source, config)).toBe(source);
    expect(source).not.toMatch(/apple-mapkit|blob:|wasm-unsafe-eval/);
  });

  it.each([
    "https://surf.test",
    "surf.test/",
    "SURF.test",
    "surf.test:8787",
    " surf.test",
    "surf..test",
    "*.example.org",
    "-surf.test",
    "surf-.test",
    "t".repeat(64) + ".test",
  ])("refuses an unreachable configured host %s without printing credentials", (bad) => {
    expect(() => atlasHeaders(source, { token, domain: bad })).toThrow(
      /^Set the Apple Maps domain to the exact lowercase hostname, without a URL or port\.$/,
    );
  });

  it("allows the CDN only in the opt-in build and keeps framing disabled", () => {
    const headers = atlasHeaders(source, { token, domain });
    const policy = /Content-Security-Policy:\s*(.+)/.exec(headers)![1]!.split("; ");
    expect(policy).toEqual([
      "default-src 'none'",
      "script-src 'self' https://cdn.apple-mapkit.com 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://*.apple-mapkit.com",
      "connect-src 'self' blob: https://*.apple-mapkit.com",
      "worker-src blob: https://*.apple-mapkit.com",
      "frame-src https://*.apple-mapkit.com",
      "font-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]);
    expect(headers).not.toContain(token);
    expect(headers).not.toContain(domain);
  });
});
