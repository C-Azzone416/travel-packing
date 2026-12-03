import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scan } from "./deployed-dependency-guard";

const temp = mkdtempSync(join(tmpdir(), "deployed-guard-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
let count = 0;
function fixture() {
  const root = join(temp, String(count++));
  const output = ".vercel/output";
  function write(path: string, contents: string | object) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  const config = `${output}/functions/index.func/.vc-config.json`;
  const map = { "app.js": ".next/app.js" };
  const functionConfig = {
    handler: "index.js",
    runtime: "nodejs22.x",
    architecture: "arm64",
    launcherType: "Nodejs",
    filePathMap: map,
  };
  const trace = { version: 1, files: ["dep.js"], fileHashes: [], symlinks: [] };
  write(`${output}/config.json`, { version: 3, routes: [] });
  write(config, functionConfig);
  write(`${output}/functions/index.func/index.js`, "module.exports = 1");
  write(".next/app.js", "module.exports = 1");
  write(".next/app.js.nft.json", trace);
  write(".next/dep.js", "module.exports = 2");
  return { root, output, config, map, functionConfig, trace, write };
}
function problems(f: ReturnType<typeof fixture>) {
  return scan(f.root, f.output).problems;
}

describe("deployed dependency guard", () => {
  it("accepts a clean function, map and trace", () => {
    expect(problems(fixture())).toEqual([]);
  });
  it("rejects a symlinked function config even with another valid map", () => {
    const f = fixture();
    const dir = `${f.output}/functions/hidden.func`;
    f.write(`${dir}/___next_launcher.cjs`, "module.exports = 1");
    f.write(`${dir}/neutral.json`, {
      ...f.functionConfig,
      architecture: "arm64",
      handler: "___next_launcher.cjs",
      filePathMap: { x: "node_modules/tar/index.js" },
    });
    f.write("node_modules/tar/index.js", "module.exports = 1");
    symlinkSync("neutral.json", join(f.root, dir, ".vc-config.json"));
    expect(problems(f)).toContain("unsupported metadata symlink");
  });
  it("rejects a symlinked dependency trace sidecar", () => {
    const f = fixture();
    f.write(".next/app.trace.json", f.trace);
    rmSync(join(f.root, ".next/app.js.nft.json"));
    symlinkSync("app.trace.json", join(f.root, ".next/app.js.nft.json"));
    expect(problems(f)).toContain("unsupported metadata symlink");
  });
  for (const name of [
    "tar",
    "vercel",
    "@vercel/fun",
    "@vercel/container",
    "@vercel/nft",
    "@mapbox/node-pre-gyp",
  ]) {
    it(`rejects ${name} in a deployment map`, () => {
      const f = fixture();
      const path = `node_modules/${name}/index.js`;
      f.write(path, "module.exports = 1");
      f.write(f.config, { ...f.functionConfig, filePathMap: { ...f.map, [path]: path } });
      expect(problems(f)).toContain("forbidden package path");
    });
    it(`rejects ${name} in a dependency trace`, () => {
      const f = fixture();
      f.write(`node_modules/${name}/index.js`, "module.exports = 1");
      f.write(".next/app.js.nft.json", { ...f.trace, files: [`../node_modules/${name}/index.js`] });
      expect(problems(f)).toContain("forbidden package path");
    });
  }
  it("rejects a known implementation in a neutral file", () => {
    const f = fixture();
    f.write(".next/dep.js", "TAR_ENTRY_INVALID checksum failure path is required");
    expect(problems(f)).toContain("forbidden module reference or known implementation");
  });
  it("does not reject incidental package names", () => {
    const f = fixture();
    f.write(".next/dep.js", "a tar and vercel are mentioned");
    expect(problems(f)).toEqual([]);
  });
  it.each([
    [
      "missing output config",
      (f: ReturnType<typeof fixture>) => rmSync(join(f.root, f.output, "config.json")),
    ],
    ["missing function config", (f: ReturnType<typeof fixture>) => rmSync(join(f.root, f.config))],
    [
      "missing mapped source",
      (f: ReturnType<typeof fixture>) => rmSync(join(f.root, ".next/app.js")),
    ],
    [
      "missing trace reference",
      (f: ReturnType<typeof fixture>) => rmSync(join(f.root, ".next/dep.js")),
    ],
    [
      "unsupported trace",
      (f: ReturnType<typeof fixture>) =>
        f.write(".next/app.js.nft.json", { ...f.trace, version: 2 }),
    ],
    [
      "unsupported map",
      (f: ReturnType<typeof fixture>) =>
        f.write(f.config, { ...f.functionConfig, filePathMap: [] }),
    ],
    [
      "escaping map",
      (f: ReturnType<typeof fixture>) =>
        f.write(f.config, { ...f.functionConfig, filePathMap: { x: "../outside" } }),
    ],
    [
      "directory cycle",
      (f: ReturnType<typeof fixture>) => symlinkSync(".", join(f.root, f.output, "functions/loop")),
    ],
    [
      "dangling link",
      (f: ReturnType<typeof fixture>) =>
        symlinkSync("missing", join(f.root, f.output, "functions/link")),
    ],
    [
      "escaping link",
      (f: ReturnType<typeof fixture>) =>
        symlinkSync(temp, join(f.root, f.output, "functions/link")),
    ],
  ])("rejects %s", (_name, mutate) => {
    const f = fixture();
    mutate(f);
    expect(problems(f).length).toBeGreaterThan(0);
  });
});
