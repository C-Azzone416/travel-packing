// Edits sixteen files of the locked Vercel CLI after `npm ci`, before anything runs it (see "Hardening" in README.md):
// 1. both copies of tar-fs that Vercel compiled into its scripts (1.16.3 and 1.16.5, GHSA-vj76-c3g6-qr5v) are removed;
// 2. only the Next.js and static builders can be loaded, and no builder can be installed at run time (the CLI would otherwise
//    `npm install` the real Go or container builder, with tar 7 inside, into .vercel/builders, outside the lock);
// 3. the launcher always runs this JavaScript CLI (it would otherwise search every parent folder's node_modules for a compiled
//    CLI, which macOS runs by default, and none of these edits apply to that program);
// 4. `vercel dev` and the runner for CLI extensions, which nothing here uses, are emptied, with the old libraries in them;
// 5. old libraries compiled into the files that are left are deleted, and the fixed releases are loaded (fixed-libraries.mjs).
// Every file must match its SHA-256 before and after, so an upgraded or altered CLI stops here instead of running unpatched.
// Usage: node tools/vercel-cli/harden.mjs [--check]
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { withFixed, withFixedToml, withFixedYamlChunk, withLockedZod } from "./fixed-libraries.mjs";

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

/** Empties a file that nothing here needs: loading it is an error that says why. */
const remove = (what) => () =>
  `throw new Error("${what} was removed from this locked Vercel CLI (tools/vercel-cli/harden.mjs)");\n`;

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
  {
    file: "commands/dev/index.js",
    edit: remove("vercel dev"),
    before: "8ceb2019bce82af8c2334e22821a34a7d6e239e9b43af523119fc08e89cddd77",
    after: "6634be741dd978af5447891adf25c4c540d7a4ba73ff36d4014547e4ab126395",
  },
  {
    file: "chunks/exec-NMRO6DIZ.js",
    edit: remove("The CLI extension runner"),
    before: "87d51a5647bb8de13715fe6d15bd3bcb4cbb3f0b8fc8e85eb341214442782cab",
    after: "2e8a0afb84270fa96ac4e22d6c57ef15ef8d74b7712d600368ee0c04b99b44d2",
  },
  {
    file: "chunks/chunk-5S2NK6K6.js",
    edit: withFixed(
      "minimatch@3.1.2",
      "brace-expansion@1.1.15",
      "minimatch@5.0.1",
      "brace-expansion@2.1.1",
      "js-yaml@4.1.0",
      "path-to-regexp@6.1.0",
      "semver@6.3.1",
    ),
    before: "6201865b63f3ee63b64e51ae6f7f12261bb1e49d68fd78f64ea2f4cae7e4200a",
    after: "d8e12954130ce535d42a9a693621eca493b240dbb932041330095a42c3945c09",
  },
  {
    file: "chunks/chunk-MVCAUS4F.js",
    edit: withFixed("js-yaml@3.13.1"),
    before: "48a63bbeb718e6c5b6b5850ca38b314ab7daf4d730d755770a8bc18011ef8fb9",
    after: "1921983f566f5d0e507ce8e9f64e3eb8d889cc39d03fa5cd5b41edbb9a0cb54d",
  },
  {
    file: "chunks/chunk-V6Y6UK6B.js",
    edit: withFixedYamlChunk,
    before: "f4354964d961c14962f74b0308512a958d5d0c812e42f27d5c4cfca7e409e2e4",
    after: "1be3b771e3dd7c4cc0d8acb79c9788948067a6c97951a5f197fe1c9450b94f6c",
  },
  {
    file: "../../@vercel/cli-config/dist/index.js",
    edit: withLockedZod,
    before: "653761ad32e10601c746068d40ce5b6db518519080ac78a7e98a4d075862e4cc",
    after: "0583f9daf0e38a1c7143891b3f83fcd2c554c35d50cb06f300a8d0d55159ee03",
  },
  {
    file: "chunks/chunk-KKCBFBJK.js",
    edit: withFixed("cross-spawn@7.0.6"),
    before: "7f25b145edeb3e8cce846618b29774b70d3a56ea16f6e535b644a8bde0c74c46",
    after: "d4e76a075e0b2a262f1b3fb7e15ffcbce4745e4fe65369790e406a6201c11492",
  },
  {
    file: "chunks/chunk-BPUANOGW.js",
    edit: withFixed("semver@5.7.2"),
    before: "0526dad1a08120f11f4a25ba1c6b550300e903446ff17353380b6d75cc7d53e2",
    after: "2ca731dcc2439216064b528410ca182be103ebe75b3866c938f93176c8b37067",
  },
  {
    file: "commands/build/index.js",
    edit: withFixed("ajv@6.12.3"),
    before: "3431e48f85ea5c994d670ff1ea9eb5b2c56c1cb321158c274043fbdf574368f1",
    after: "763cb49968a4c0776ac29b12176824f6a2f0e8350d59241ddeba1fc0050f3a78",
  },
  {
    file: "../../@vercel/build-utils/dist/index.js",
    edit: (text) =>
      withFixedToml(
        withFixed(
          "minimatch@3.1.2",
          "brace-expansion@1.1.15",
          "minimatch@5.0.1",
          "brace-expansion@2.1.1",
          "js-yaml@3.13.1",
          "path-to-regexp@6.1.0",
          "cross-spawn@6.0.5",
          "semver@5.7.2",
          "semver@6.3.1",
        )(text),
      ),
    before: "cfc9f3c4c5fe11c8b664cecb35162eaba52aa1c035a06091fd281e6dbd65fa8b",
    after: "650ff9f120be9fd27f43bff847343cdcd9c327771d0261052f2f145e8146c472",
  },
  {
    file: "../../@vercel/next/dist/index.js",
    edit: withFixed(
      "minimatch@3.1.2",
      "brace-expansion@1.1.15",
      "path-to-regexp@6.1.0",
      "semver@6.3.1",
    ),
    before: "1772bf19d27633a11377f518bfd328db64372b259fb1884670839d57336348e9",
    after: "0bce1681493dd02b3ca4b2061b1cc5602d314ec40093c6ba77278253749a19e3",
  },
  {
    file: "../../@vercel/next/dist/adapter/index.js",
    edit: withFixed("picomatch@4.0.1"),
    before: "5ca5edd3843ef9cc220a8afab509ae2ddc9ae37f1b6f8ca4e69b15fff10bbecd",
    after: "6dc976a5be6bf35d1915dd5ea920c953c3ed636d221ddf5d8ff7182faa5e5111",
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
