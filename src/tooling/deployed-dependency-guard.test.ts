import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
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
type Fixture = ReturnType<typeof fixture>;

function problems(f: Fixture) {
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
  it.each([
    "TAR_ENTRY_INVALID checksum failure path is required",
    "async function hydrateFilesMap(files,filesMap,repoRootPath,fileFsRefsCache,prebuilt) { validatePrebuiltFilePath(fsPath,rootPath,options); }",
    'import "tar/entry";',
  ])("rejects a forbidden reference or implementation in a neutral file (%#)", (text) => {
    const f = fixture();
    f.write(".next/dep.js", text);
    expect(problems(f)).toContain("forbidden module reference or known implementation");
  });
  it("does not reject incidental package names", () => {
    const f = fixture();
    f.write(".next/dep.js", "a tar and vercel are mentioned");
    expect(problems(f)).toEqual([]);
  });
  it.each(["missing", ".."])("rejects output directory %s before scanning any files", (output) => {
    const f = fixture();
    expect(scan(f.root, output)).toEqual({
      problems: ["invalid workspace or output directory"],
      files: 0,
      maps: 0,
      traces: 0,
    });
  });

  it("counts a shared trace once, even when the map references it directly", () => {
    const f = fixture();
    f.write(f.config, {
      ...f.functionConfig,
      filePathMap: { ...f.map, "app.js.nft.json": ".next/app.js.nft.json" },
    });
    expect(scan(f.root, f.output)).toMatchObject({ problems: [], maps: 1, traces: 1 });
  });

  it("requires a trace even when all mapped source files are present", () => {
    const f = fixture();
    rmSync(join(f.root, ".next/app.js.nft.json"));
    expect(problems(f)).toEqual(["no dependency traces"]);
  });

  it("reports malformed metadata and the resulting lack of a valid function map", () => {
    const f = fixture();
    f.write(f.config, "{");
    expect(problems(f)).toEqual(
      expect.arrayContaining(["unreadable or malformed JSON", "no valid function configurations"]),
    );
  });

  it("checks the destination even when its source has an ordinary filename", () => {
    const f = fixture();
    f.write(f.config, {
      ...f.functionConfig,
      filePathMap: { "node_modules/tar/index.js": ".next/app.js" },
    });
    expect(problems(f)).toEqual(["forbidden package path"]);
  });

  const missingReference = "missing, escaping, or invalid reference";
  it("requires a prerender fallback to exist inside the output", () => {
    const f = fixture();
    function setFallback(fsPath: string) {
      f.write(`${f.output}/home.prerender-config.json`, {
        type: "Prerender",
        fallback: { type: "FileFsRef", fsPath },
      });
    }
    setFallback("../../.next/app.js"); // Present in the workspace, outside the output.
    expect(problems(f)).toEqual([missingReference]);
    setFallback("static/home.html");
    expect(problems(f)).toEqual([missingReference]);
    f.write(`${f.output}/static/home.html`, "<main>Sample</main>");
    expect(problems(f)).toEqual([]);
  });

  it.each([
    {},
    { type: "Prerender", fallback: "home.html" },
    { type: "Prerender", fallback: { type: "Other", fsPath: "home.html" } },
    { type: "Prerender", fallback: { type: "FileFsRef", fsPath: 1 } },
    { type: "Prerender", fallback: { type: "FileFsRef", fsPath: "" } },
  ])("rejects an unsupported prerender config %j", (config) => {
    const f = fixture();
    f.write(`${f.output}/home.prerender-config.json`, config);
    expect(problems(f)).toEqual(["unsupported prerender configuration"]);
  });

  it("checks the package name even when the file path is neutral", () => {
    const f = fixture();
    f.write(`${f.output}/assets/package.json`, { name: "sample" });
    expect(problems(f)).toEqual([]);
    f.write(`${f.output}/assets/package.json`, { name: "tar" });
    expect(problems(f)).toEqual(["forbidden package metadata"]);
  });

  const invalid: [string, (f: Fixture) => void, string][] = [
    [
      "missing output config",
      (f) => rmSync(join(f.root, f.output, "config.json")),
      "unsupported output configuration",
    ],
    [
      "missing function config",
      (f) => rmSync(join(f.root, f.config)),
      "missing function configuration",
    ],
    ["missing mapped source", (f) => rmSync(join(f.root, ".next/app.js")), missingReference],
    ["missing trace reference", (f) => rmSync(join(f.root, ".next/dep.js")), missingReference],
    [
      "unsupported trace",
      (f) => f.write(".next/app.js.nft.json", { ...f.trace, version: 2 }),
      "unsupported dependency trace",
    ],
    [
      "cyclic trace",
      (f) => f.write(".next/app.js.nft.json", { ...f.trace, files: ["app.js.nft.json"] }),
      "cyclic dependency trace",
    ],
    [
      "absolute trace entry",
      (f) =>
        f.write(".next/app.js.nft.json", { ...f.trace, files: [join(f.root, ".next/dep.js")] }),
      "invalid dependency reference",
    ],
    [
      "unsupported map",
      (f) => f.write(f.config, { ...f.functionConfig, filePathMap: [] }),
      "unsupported function configuration",
    ],
    [
      "map source in another workspace",
      (f) => {
        const sibling = fixture();
        // Use a leaf file so a separate trace check cannot cause the same diagnostic.
        const source = relative(f.root, join(sibling.root, ".next/dep.js"));
        f.write(f.config, { ...f.functionConfig, filePathMap: { ...f.map, x: source } });
      },
      missingReference,
    ],
    [
      "map destination outside the function",
      (f) =>
        f.write(f.config, {
          ...f.functionConfig,
          filePathMap: { ...f.map, "../app.js": ".next/app.js" },
        }),
      "invalid function mapping",
    ],
    [
      "absolute map source",
      (f) =>
        f.write(f.config, {
          ...f.functionConfig,
          filePathMap: { x: join(f.root, ".next/app.js") },
        }),
      "invalid function mapping",
    ],
    [
      "directory cycle",
      (f) => symlinkSync(".", join(f.root, f.output, "functions/loop")),
      "cyclic directory reference",
    ],
    [
      "dangling link",
      (f) => symlinkSync("missing", join(f.root, f.output, "functions/link")),
      missingReference,
    ],
    [
      "escaping link",
      (f) => symlinkSync(temp, join(f.root, f.output, "functions/link")),
      missingReference,
    ],
  ];
  it.each(invalid)("rejects %s", (_name, mutate, reason) => {
    const f = fixture();
    mutate(f);
    expect(problems(f)).toContain(reason);
  });
});
