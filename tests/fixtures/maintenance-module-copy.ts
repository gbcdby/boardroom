import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

// Relocate only actual module-specifier syntax in trusted fixture copies.
// In particular, comments, strings containing source text, and import.meta
// are not substitutions. Explicit copy/delegate maps preserve object identity.
const repository = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const inside = (file: string) => {
  const relative = path.relative(repository, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
function relativeModule(specifier: string) {
  return /^(?:\.\.?\/)+(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:ts|mts|mjs|js|cjs)$/.test(specifier)
    && !specifier.split("/").slice(0,-1).some((part, i, parts) =>
      (part === "." || part === "..") && parts.slice(0,i).some(previous => previous !== "." && previous !== ".."));
}
export function fixtureCopyUrls(directory: string, names: Iterable<string>): ReadonlyMap<string,string> {
  assert(path.isAbsolute(directory) && inside(directory) && directory!==repository &&
    realpathSync(directory)===directory, "fixture copy directory must be canonical and private to this checkout");
  const identity=lstatSync(directory);
  assert(identity.isDirectory() && identity.uid===process.getuid?.() &&
    (identity.mode & 0o777)===0o700, "fixture copy directory is not this process's private directory");
  const result = new Map<string,string>();
  for (const name of names) {
    assert(/^[a-zA-Z0-9_-]+\.(?:ts|mts|mjs|js|cjs)$/.test(name) && !result.has("./" + name),
      "unexpected fixture copy name");
    result.set("./" + name, pathToFileURL(path.join(directory,name)).href);
  }
  return result;
}
export function relocateFixtureImports(code: string, original: string,
  copies: ReadonlyMap<string,string> = new Map(), overrides: ReadonlyMap<string,string> = new Map()): string {
  assert(path.isAbsolute(original) && inside(original) && realpathSync(original)===original &&
    lstatSync(original).isFile(), "fixture original module not canonical");
  const parsed = ts.createSourceFile(original, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const diagnostics = (parsed as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  assert(diagnostics.length === 0, "fixture source module syntax invalid");
  const edits: { start: number; end: number; replacement: string }[] = [];
  const used = new Set<string>();
  function relocate(literal: ts.Expression) {
    assert(ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal),
      "unsupported computed fixture import");
    const specifier = literal.text;
    if (!specifier.startsWith(".")) {
      assert(/^(?:node:[a-z0-9_/-]+|(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*)$/.test(specifier),
        "unsupported fixture module specifier");
      return; // Node builtin or locked package; preserve the literal.
    }
    assert(relativeModule(specifier), "unsupported relative fixture module specifier");
    let target = overrides.get(specifier);
    if (target !== undefined) used.add(specifier);
    target ??= copies.get(specifier);
    if (target === undefined) {
      const file = path.resolve(path.dirname(original),specifier);
      assert(inside(file) && realpathSync(file)===file && lstatSync(file).isFile(),
        "unknown fixture module target");
      target = pathToFileURL(file).href;
    } else {
      const url = new URL(target);
      assert(url.protocol==="file:" && !url.search && !url.hash && inside(fileURLToPath(url)),
        "invalid explicit fixture module target");
    }
    edits.push({start:literal.getStart(parsed),end:literal.getEnd(),replacement:JSON.stringify(target)});
  }
  function visit(node: ts.Node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) relocate(node.moduleSpecifier);
    else if (ts.isImportTypeNode(node)) {
      assert(ts.isLiteralTypeNode(node.argument),"unsupported fixture import type");
      relocate(node.argument.literal);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      assert(node.arguments.length===1,"unsupported fixture import arguments");
      relocate(node.arguments[0]!);
    }
    ts.forEachChild(node,visit);
  }
  visit(parsed);
  assert.equal(used.size,overrides.size,"missing explicit fixture module override");
  for (const edit of edits.sort((a,b)=>b.start-a.start)) code=code.slice(0,edit.start)+edit.replacement+code.slice(edit.end);
  return code;
}
