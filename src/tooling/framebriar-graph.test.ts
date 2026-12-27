// @vitest-environment node
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS } from "./build-markers";

// The Framebriar SDK source this app ships is vendored verbatim from one pinned MIT commit (vendor/framebriar/PROVENANCE.json).
// Two trees, deliberately separate:
//   vendor/framebriar                     the 7-file RUNTIME closure the app's imports resolve to (tsconfig paths, vitest, Next).
//   vendor/framebriar-contract-fixtures   TEST-ONLY: the real browser access controller + enrollment store (with the verbatim
//                                         files they import), used only to check the fake service against the real contract.
const RUNTIME = "vendor/framebriar";
const FIXTURES = "vendor/framebriar-contract-fixtures";
const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const RUNTIME_FILES = [
  "adapters/browser/durable-feedback.mjs",
  "adapters/browser/local-export.mjs",
  "adapters/browser/migration.mjs",
  "adapters/browser/queue.mjs",
  "adapters/browser/storage.mjs",
  "adapters/browser/submit-feedback.mjs",
  "src/protocol.mjs",
];
const CREDENTIAL_MODULES = ["playtest-access", "enrollment-store", "feedback-runtime"];

function walk(dir: string): string[] {
  return readdirSync(join(root, dir)).flatMap((entry) => {
    const path = `${dir}/${entry}`;
    return statSync(join(root, path)).isDirectory() ? walk(path) : [path];
  });
}
const relativeImports = (text: string) =>
  [...text.matchAll(/(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]);

describe.each([
  [RUNTIME, RUNTIME_FILES],
  [
    FIXTURES,
    [
      "adapters/browser/enrollment-store.mjs",
      "adapters/browser/feedback-runtime.mjs",
      "adapters/browser/migration.mjs",
      "adapters/browser/playtest-access.mjs",
      "adapters/browser/storage.mjs",
      "src/protocol.mjs",
    ],
  ],
] as const)("%s", (dir, files) => {
  const manifest = JSON.parse(read(`${dir}/PROVENANCE.json`).toString("utf8"));

  it("is exactly the listed files, the MIT LICENSE and the manifest", () => {
    const present = walk(dir)
      .map((path) => path.slice(dir.length + 1))
      .sort();
    expect(present).toEqual([...files, "LICENSE", "PROVENANCE.json"].sort());
    expect(Object.keys(manifest.files).sort()).toEqual([...files, "LICENSE"].sort());
  });

  it("is verbatim: every file matches the pinned upstream commit's byte count and sha256", () => {
    expect(manifest.commit).toBe("47e2f8e222804dc1d4c2d4d9b19cb1cdafde1cc4");
    expect(manifest.source).toBe("https://github.com/masra91/framebriar");
    for (const [file, info] of Object.entries<{ sha256: string; bytes: number; gitBlob: string }>(
      manifest.files,
    )) {
      const bytes = read(`${dir}/${file}`);
      expect(bytes.length, file).toBe(info.bytes);
      expect(sha(bytes), file).toBe(info.sha256);
      // The git blob id is sha1("blob <size>\0" + content): the identifier the pinned commit's tree uses.
      const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      expect(blob, file).toBe(info.gitBlob);
    }
  });

  it("carries the MIT licence of the pinned repository, which is also served as a public asset", () => {
    const licence = read(`${dir}/LICENSE`);
    expect(sha(licence)).toBe("2ef7ca69fa9d6aefc4ec1082da8a2861f5cca578b8ac63f74a7f69592208feaf");
    expect(licence.toString("utf8")).toContain("MIT License\n\nCopyright (c) 2026 Mason Allen");
    expect(read("public/third-party/framebriar-LICENSE.txt").equals(licence)).toBe(true);
  });

  it("imports only inside itself, and nothing from the network or npm", () => {
    const all = new Set(files);
    for (const file of files) {
      for (const specifier of relativeImports(read(`${dir}/${file}`).toString("utf8"))) {
        expect(specifier.startsWith("."), `${file} imports ${specifier}`).toBe(true);
        expect(all.has(posix.join(posix.dirname(file), specifier)), `${file} -> ${specifier}`).toBe(
          true,
        );
      }
    }
  });
});

describe("the app's runtime SDK cannot reach a browser credential controller", () => {
  it("holds none of the credential modules and none of their marker text", () => {
    for (const name of CREDENTIAL_MODULES)
      expect(
        RUNTIME_FILES.some((file) => file.includes(name)),
        name,
      ).toBe(false);
    for (const file of RUNTIME_FILES)
      for (const marker of FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS)
        expect(read(`${RUNTIME}/${file}`).toString("utf8"), file).not.toContain(marker.text);
  });

  it("has credential markers whose text is only in the test fixtures", () => {
    for (const marker of FRAMEBRIAR_BROWSER_CREDENTIAL_MARKERS) {
      expect(marker.source.startsWith(`${FIXTURES}/`)).toBe(true);
      expect(read(marker.source).toString("utf8")).toContain(marker.text);
    }
  });

  it("is imported by no app file: only tests reach the fixtures, and the alias never maps to them", () => {
    const offenders = walk("src")
      .filter(
        (path) =>
          /\.(ts|tsx|mjs)$/.test(path) &&
          !/\.test\.(ts|tsx)$/.test(path) &&
          !path.startsWith("src/test/"),
      )
      .filter((path) =>
        relativeImports(read(path).toString("utf8")).some(
          (specifier) =>
            specifier.includes("framebriar-contract-fixtures") ||
            /^@masra91\/framebriar\/browser\/(?:playtest-access|enrollment-store|feedback-runtime)$/.test(
              specifier,
            ),
        ),
      );
    // The client-bundle checks scan the build output for the marker texts; this proves no source path leads there either.
    expect(offenders).toEqual([]);
    const config = [read("tsconfig.json"), read("vitest.config.ts"), read("next.config.ts")].join(
      "\n",
    );
    expect(config).not.toContain("framebriar-contract-fixtures");
  });

  it("makes the credential module specifiers unresolvable through the runtime alias", () => {
    for (const name of CREDENTIAL_MODULES)
      expect(() => read(`${RUNTIME}/adapters/browser/${name}.mjs`), name).toThrow();
  });
});
