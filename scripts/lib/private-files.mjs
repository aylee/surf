// Ignore rules won't catch a file already added to the index.
export function isLocalConfig(path) {
  return (
    (/\.dev\.vars/i.test(path) && !path.endsWith(".dev.vars.example")) ||
    /(?:^|\/)(?:\.env|\.worker-secrets)(?!\.example$)(?:[.~-]|$)/i.test(path) ||
    /(?:^|\/)(?:\.wrangler\/|wrangler\.instance\.jsonc$)/i.test(path)
  );
}
