// Vite is already a direct dependency of this workspace. Parse real calls and
// imports so examples in strings or comments cannot trip architecture checks.
import { parseSync, Visitor } from "vite";

function name(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression")
    return node.computed ? node.property.value : node.property.name;
}

export function architectureSyntax(path, source) {
  const { program, errors } = parseSync(path, source);
  if (errors.length) throw new Error(`${path}: ${errors[0].message}`);
  const imports = [];
  const ambient = [];
  function dependency({ source }) {
    const id =
      source?.type === "TemplateLiteral" && !source.expressions.length
        ? source.quasis[0].value.cooked
        : source?.value;
    if (typeof id === "string") imports.push({ id, start: source.start });
  }
  new Visitor({
    ImportDeclaration: dependency,
    ExportNamedDeclaration: dependency,
    ExportAllDeclaration: dependency,
    ImportExpression: dependency,
    TSImportType: dependency,
    CallExpression(node) {
      // Date(x) ignores x and reads the clock. Only new Date(x) uses x.
      if (["Date", "fetch"].includes(name(node.callee))) ambient.push(node.callee);
    },
    NewExpression(node) {
      if (name(node.callee) === "Date" && !node.arguments.length) ambient.push(node);
    },
    MemberExpression(node) {
      const member = `${name(node.object)}.${name(node)}`;
      if (member === "Date.now" || member === "Math.random") ambient.push(node);
    },
  }).visit(program);
  return { imports, ambient };
}
