// Edits four files of the locked Vercel CLI after `npm ci`, before anything runs it (see "Hardening" in README.md):
// 1. both copies of tar-fs that Vercel compiled into its scripts (1.16.3 and 1.16.5, GHSA-vj76-c3g6-qr5v) are removed;
// 2. only the Next.js and static builders can be loaded, and no builder can be installed at run time (the CLI would otherwise
//    `npm install` the real Go or container builder, with tar 7 inside, into .vercel/builders, outside the lock);
// 3. the launcher always runs this JavaScript CLI (it would otherwise search every parent folder's node_modules for a compiled
//    CLI, which macOS runs by default, and none of these edits apply to that program).
// Every file must match its SHA-256 before and after, so an upgraded or altered CLI stops here instead of running unpatched.
// Usage: node tools/vercel-cli/harden.mjs [--check]
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const dist = new URL("./node_modules/vercel/dist/", import.meta.url);

/** Replaces the one occurrence of `from`; anything else means this is not the file the edit was written for. */
function replaceOnce(text, from, to) {
  const at = text.indexOf(from);
  if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error(`expected exactly one: ${from}`);
  return text.slice(0, at) + to + text.slice(at + from.length);
}

/** Swaps the bundled tar-fs module for one that has the same two names and refuses to run. */
function removeTarFs(text) {
  const start = text.indexOf("var require_tar_fs=__commonJS({");
  const end = text.indexOf("}});", start) + "}});".length;
  const body = text.slice(start, end);
  if (start < 0 || !/node_modules\/tar-fs\/index\.js/.test(body))
    throw new Error("tar-fs not found");
  return replaceOnce(
    text,
    body,
    `var require_tar_fs=__commonJS({"removed-archive-library"(exports){exports.pack=exports.extract=()=>{throw new Error("The archive library was removed from this locked Vercel CLI (tools/vercel-cli/harden.mjs)")}}});`,
  );
}

const GUARD = `function denyUnsupportedBuilders(specs,cwd){let unsupported=[...specs].filter(spec=>spec!=="@vercel/next"&&spec!=="@vercel/static");if(unsupported.length)throw new Error("Builder not allowed in this locked Vercel CLI: "+unsupported.join(", ")+" (tools/vercel-cli/harden.mjs)");if(isManagedBuildersInstall()||process.env.VERCEL_BUILDERS_DIR||require_("fs").existsSync(join(cwd,VERCEL_DIR,"builders")))throw new Error("Builders outside the locked Vercel CLI are not allowed (tools/vercel-cli/harden.mjs)")}async function denyBuilderInstall(_dir,specs){throw new Error("Installing a builder at run time is not allowed: "+[...specs].join(", ")+" (tools/vercel-cli/harden.mjs)")}`;

function restrictBuilders(text) {
  const entry = "async function importBuilders(builderSpecs,cwd,span){";
  return replaceOnce(
    replaceOnce(text, entry, `${GUARD}${entry}denyUnsupportedBuilders(builderSpecs,cwd);`),
    "output_manager_default.debug(message),installBuilders,isNativeBinaryInstall:",
    "output_manager_default.debug(message),installBuilders:denyBuilderInstall,isNativeBinaryInstall:",
  );
}

/** The first statement of the launcher's only search for a compiled CLI. */
export const NATIVE_OFF =
  "  return null; // tools/vercel-cli/harden.mjs: never run a compiled CLI\n";
const NATIVE_SEARCH = "function resolveNative() {\n";
const forceJavaScript = (text) => replaceOnce(text, NATIVE_SEARCH, NATIVE_SEARCH + NATIVE_OFF);

export const EDITS = [
  {
    file: "vc.js",
    edit: forceJavaScript,
    before: "e435351dda801bdc13c0835d58554fe9eb2451c557e670f2ef4df18b6f75ed1d",
    after: "c7cfb056f5e8876b50c78b9c3adab2ac9ab2c8ea2784462e30861060892350ec",
  },
  {
    file: "chunks/chunk-WN7EJWN4.js",
    edit: removeTarFs,
    before: "193a4c91f0d1e553cf3a4ec9683fc6ba04003929fc0db4a9f1bdb906c53077fe",
    after: "21034b5d1f25b9d43f7185e16f8f81bf33437a59888fd20bc0280641c90c5e2d",
  },
  {
    file: "chunks/chunk-LYU4MVL5.js",
    edit: removeTarFs,
    before: "162ae0d419971fd14d735b68fefbb34097bb3c619efefa77550b340797150802",
    after: "c6826d9d30e27c3e17997df71bb94024d7a8315f40d98b64338d9435af208b70",
  },
  {
    file: "chunks/chunk-PAOR4MQZ.js",
    edit: restrictBuilders,
    before: "1dcf0ca42708ba2febc8f5978b5b79033c575e5454546766ed16111e5bf32f9d",
    after: "4bf04591774ea6d1a88a58afa1324df4a3a286d0e4f039eca84e60138acb5a2f",
  },
];

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The text the file must have; throws unless `text` is exactly the original or already exactly the result. */
export function harden({ file, edit, before, after }, text) {
  const found = sha256(text);
  if (found === after) return text;
  if (found !== before) throw new Error(`${file}: unexpected SHA-256 ${found}; review it again`);
  const result = edit(text);
  if (sha256(result) !== after)
    throw new Error(`${file}: edited to an unexpected SHA-256 ${sha256(result)}`);
  return result;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  // All results are computed before the first write, so a mismatch in any file changes none.
  const results = EDITS.map((entry) => {
    const url = new URL(entry.file, dist);
    const text = readFileSync(url, "utf8");
    const result = harden(entry, text);
    if (check && result !== text) throw new Error(`${entry.file}: not hardened`);
    return { url, result };
  });
  if (!check) for (const { url, result } of results) writeFileSync(url, result);
  console.log(`ok: the locked Vercel CLI is hardened (${results.length} files)`);
}
