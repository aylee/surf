type Maps = { token: string; domain: string };

// Only the emitted policy needs Apple's script, tiles, frames and workers.
export function atlasHeaders(source: string, { token, domain }: Maps): string {
  if (!token.trim() || !domain.trim()) return source;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (domain.length > 253 || !domain.split(".").every((s) => label.test(s))) {
    throw new Error(
      "Set the Apple Maps domain to the exact lowercase hostname, without a URL or port.",
    );
  }
  const cdn = "https://*.apple-mapkit.com";
  return source
    .replace(
      "script-src 'self'",
      "script-src 'self' https://cdn.apple-mapkit.com 'wasm-unsafe-eval'",
    )
    .replace("img-src 'self' data:", `img-src 'self' data: blob: ${cdn}`)
    .replace(
      "connect-src 'self'",
      `connect-src 'self' blob: ${cdn}; worker-src blob: ${cdn}; frame-src ${cdn}`,
    );
}
