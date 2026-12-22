export function extractCssReferencePaths(
  cssText: string,
  stylesheetPath: string,
  configuredUrl: string
): { path: string; kind: "css" | "image" | "font" }[];
