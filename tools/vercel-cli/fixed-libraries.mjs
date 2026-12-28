// Vercel compiled old copies of these libraries into the CLI's scripts. harden.mjs deletes each copy and loads the official fixed
// release instead. Those releases are ordinary dependencies in this folder's lockfile (named fixed-*), so `npm audit` and
// Dependabot see them. Each stays on the major version the CLI was built with.
import { Script } from "node:vm";

/** Bundled package -> its entry file, and the installed package that replaces it (null: only the libraries above used it). */
const LIBRARIES = {
  "ajv@6.12.3": ["lib/ajv.js", "fixed-ajv-6"],
  "brace-expansion@1.1.15": ["index.js", null],
  "brace-expansion@2.1.1": ["index.js", null],
  "cross-spawn@6.0.5": ["index.js", "fixed-cross-spawn-6"],
  "cross-spawn@7.0.6": ["index.js", "fixed-cross-spawn-7"],
  "js-yaml@3.13.1": ["index.js", "fixed-js-yaml-3"],
  "js-yaml@4.1.0": ["index.js", "fixed-js-yaml-4"],
  "minimatch@3.1.2": ["minimatch.js", "fixed-minimatch-3"],
  "minimatch@5.0.1": ["minimatch.js", "fixed-minimatch-5"],
  "path-to-regexp@6.1.0": ["dist/index.js", "fixed-path-to-regexp-6"],
  "picomatch@4.0.1": ["index.js", "fixed-picomatch-4"],
  "semver@5.7.2": ["semver.js", "fixed-semver-5"],
  "semver@6.3.1": ["semver.js", "fixed-semver-6"],
};
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

function isWholeBody(body) {
  try {
    new Script(`(function(){${body}\n})`);
    return true;
  } catch {
    return false;
  }
}

/** The end of the module body that starts at `start`: the first `}})` before which the code parses. */
function bodyEnd(text, start) {
  for (let end = text.indexOf("}", start); end >= 0; end = text.indexOf("}", end + 1))
    if (/^\}\s*\}\s*\)/.test(text.slice(end, end + 40)) && isWholeBody(text.slice(start, end)))
      return end;
  throw new Error("a bundled module has no end");
}

function replaceLibrary(text, id) {
  const [entry, fixed] = LIBRARIES[id];
  const name = id.slice(0, id.lastIndexOf("@"));
  const label = `[^"\\n]*node_modules/\\.pnpm/${escape(id)}(?:_[^/"\\n]*)?/node_modules/${escape(name)}/`;
  const header = new RegExp(`"${label}([^"\\n]+)"\\([^)]*\\)\\s*\\{`, "g");
  let result = "";
  let from = 0;
  let entries = 0;
  for (let found = header.exec(text); found; found = header.exec(text)) {
    const end = bodyEnd(text, header.lastIndex);
    const load = found[1] === entry && fixed;
    if (found[1] === entry) entries += 1;
    result += text.slice(from, found.index);
    result += load
      ? `"${fixed}"(exports,module){module.exports=require("${fixed}")`
      : `"removed"(){throw new Error("removed by tools/vercel-cli/harden.mjs")`;
    from = end;
    header.lastIndex = end;
  }
  if (entries !== 1) throw new Error(`expected one bundled ${id}, found ${entries}`);
  // The bundler's own `// path` comments, which would otherwise still name the old version.
  return (result + text.slice(from)).replace(new RegExp(`^// ${label}.*\\n`, "gm"), "");
}

/** The edit for one file: each named library is replaced by its fixed release. */
export const withFixed =
  (...ids) =>
  (text) =>
    ids.reduce(replaceLibrary, text);

/** smol-toml is compiled in as plain functions, all in one stretch of the file, of which only `parse` is used. */
export function withFixedToml(text) {
  const start = text.indexOf("function getLineColFromPtr(");
  const last = text.indexOf('/node_modules/smol-toml/dist/index.js"(){init_parse();', start);
  const end = text.indexOf("}});", last) + "}});".length;
  const old = text.slice(start, end);
  if (start < 0 || last < 0 || /"(?:src|\.\.\/(?!\.\.\/node_modules))/.test(old))
    throw new Error("smol-toml not found");
  return `${text.slice(0, start)}var init_dist=()=>{},parse=(text)=>require("fixed-smol-toml").parse(text);${text.slice(end)}`;
}

/** One chunk is js-yaml 4.1.0 and nothing else, with no `node_modules` path label: only its imports and exports are kept. */
export function withFixedYamlChunk(text) {
  const start = text.indexOf("function isNothing(subject)");
  const names = "export{load,dump,js_yaml_default};";
  if (start < 0 || !text.includes("js-yaml 4.1.0 https://") || !text.includes(names))
    throw new Error("the js-yaml chunk was not found");
  return `${text.slice(0, start)}const js_yaml_default=require("fixed-js-yaml-4"),{load,dump}=js_yaml_default;${names}\n`;
}

/** @vercel/cli-config ships its modules twice: as they are, and as one file with zod 4.1.11 inside. The first use the locked zod. */
export function withLockedZod(text) {
  // Node reads the export names for `import` from this statement, which never runs.
  const names = /0&&\(module\.exports=\{[\w$,]+\}\);\s*$/.exec(text);
  if (!names || !text.includes('"$ZodError"')) throw new Error("the bundled zod was not found");
  const own = ["types", "schema", "cli-config", "cred-storage", "paths"];
  return `"use strict";module.exports={${own.map((file) => `...require("./${file}.js")`)}};${names[0]}`;
}
