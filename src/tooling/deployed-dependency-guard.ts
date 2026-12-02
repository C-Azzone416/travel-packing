import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

const packages = [
  "tar",
  "vercel",
  "@vercel/fun",
  "@vercel/container",
  "@vercel/nft",
  "@mapbox/node-pre-gyp",
];
const packagePattern = packages
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");
const moduleReference = new RegExp(
  `(?:require\\s*\\(|import\\s*\\(|from\\s+|import\\s+)[\\s]*["'](?:${packagePattern})(?:/[^"']*)?["']`,
);
const packagePath = new RegExp(`(?:^|/)node_modules/(?:${packagePattern})(?:/|$)`);

type Result = { problems: string[]; files: number; maps: number; traces: number };
type JsonObject = Record<string, unknown>;

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Scans observable deployed files and their supported references. Build-time execution is not protected. */
export function scan(workspaceRoot: string, outputDir: string): Result {
  const result: Result = { problems: [], files: 0, maps: 0, traces: 0 };
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const activeDirs = new Set<string>();
  const activeTraces = new Set<string>();
  const seenTraces = new Set<string>();
  let root: string;
  let output: string;
  const problem = (message: string) => result.problems.push(message);
  try {
    root = realpathSync(workspaceRoot);
    output = realpathSync(resolve(workspaceRoot, outputDir));
    if (!within(root, output)) throw new Error();
  } catch {
    problem("invalid workspace or output directory");
    return result;
  }

  function within(base: string, path: string): boolean {
    const part = relative(base, path);
    return part === "" || (!part.startsWith(`..${sep}`) && part !== ".." && !isAbsolute(part));
  }
  function checked(path: string, base = root): string | undefined {
    try {
      if (!within(base, resolve(path))) throw new Error();
      const real = realpathSync(path);
      if (!within(base, real)) throw new Error();
      return real;
    } catch {
      problem("missing, escaping, or invalid reference");
      return undefined;
    }
  }
  function json(path: string): unknown {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      problem("unreadable or malformed JSON");
      return undefined;
    }
  }
  function trace(path: string): void {
    const real = checked(path);
    if (!real) return;
    if (activeTraces.has(real)) {
      problem("cyclic dependency trace");
      return;
    }
    if (seenTraces.has(real)) return;
    seenTraces.add(real);
    activeTraces.add(real);
    result.traces++;
    const data = json(real);
    if (
      !object(data) ||
      data.version !== 1 ||
      !Array.isArray(data.files) ||
      !Array.isArray(data.fileHashes) ||
      !Array.isArray(data.symlinks) ||
      data.symlinks.length !== 0 ||
      !data.files.every((entry) => typeof entry === "string" && entry.length > 0)
    ) {
      problem("unsupported dependency trace");
      activeTraces.delete(real);
      return;
    }
    for (const entry of data.files as string[]) {
      if (isAbsolute(entry)) {
        problem("invalid dependency reference");
        continue;
      }
      visit(resolve(dirname(real), entry), false);
    }
    activeTraces.delete(real);
  }
  function config(path: string): void {
    const data = json(path);
    if (
      !object(data) ||
      !object(data.filePathMap) ||
      typeof data.handler !== "string" ||
      typeof data.runtime !== "string" ||
      typeof data.architecture !== "string" ||
      typeof data.launcherType !== "string" ||
      !/^nodejs[0-9]+\.x$/.test(data.runtime) ||
      Object.keys(data.filePathMap).length === 0
    ) {
      problem("unsupported function configuration");
      return;
    }
    result.maps++;
    for (const [dest, source] of Object.entries(data.filePathMap)) {
      if (
        !dest ||
        isAbsolute(dest) ||
        !within(dirname(path), resolve(dirname(path), dest)) ||
        typeof source !== "string" ||
        !source ||
        isAbsolute(source)
      ) {
        problem("invalid function mapping");
        continue;
      }
      if (packagePath.test(dest.replaceAll("\\", "/"))) problem("forbidden package path");
      visit(resolve(root, source), false);
    }
  }
  function visit(path: string, inOutput: boolean): void {
    try {
      if (
        /\/(?:\.vc-config\.json|[^/]*\.prerender-config\.json|[^/]*\.nft\.json)$/.test(path) &&
        lstatSync(path).isSymbolicLink()
      ) {
        problem("unsupported metadata symlink");
        return;
      }
    } catch {
      /* checked reports missing references */
    }
    const real = checked(path, inOutput ? output : root);
    if (!real) return;
    if (
      packagePath.test(path.replaceAll("\\", "/")) ||
      packagePath.test(real.replaceAll("\\", "/"))
    ) {
      problem("forbidden package path");
    }
    try {
      const stat = lstatSync(real);
      if (stat.isDirectory()) {
        if (activeDirs.has(real)) {
          problem("cyclic directory reference");
          return;
        }
        if (seenDirs.has(real)) return;
        seenDirs.add(real);
        activeDirs.add(real);
        if (inOutput && real.endsWith(".func")) {
          const configPath = resolve(real, ".vc-config.json");
          if (!checked(configPath, output)) problem("missing function configuration");
        }
        for (const name of readdirSync(real)) visit(resolve(real, name), inOutput);
        activeDirs.delete(real);
        return;
      }
      if (!stat.isFile()) {
        problem("unsupported file type");
        return;
      }
      if (real.endsWith(".nft.json")) {
        trace(real);
        return;
      }
      if (seenFiles.has(real)) return;
      seenFiles.add(real);
      result.files++;
      if (real.endsWith("/.vc-config.json")) config(real);
      if (inOutput && real.endsWith(".prerender-config.json")) {
        const data = json(real);
        if (
          !object(data) ||
          data.type !== "Prerender" ||
          !object(data.fallback) ||
          data.fallback.type !== "FileFsRef" ||
          typeof data.fallback.fsPath !== "string" ||
          !data.fallback.fsPath ||
          isAbsolute(data.fallback.fsPath)
        ) {
          problem("unsupported prerender configuration");
        } else {
          visit(resolve(dirname(real), data.fallback.fsPath), true);
        }
      }
      const contents = readFileSync(real, "utf8");
      if (real.endsWith("/package.json")) {
        const data = json(real);
        if (object(data) && typeof data.name === "string" && packages.includes(data.name))
          problem("forbidden package metadata");
      }
      if (
        moduleReference.test(contents) ||
        (contents.includes(
          "async function hydrateFilesMap(files,filesMap,repoRootPath,fileFsRefsCache,prebuilt)",
        ) &&
          contents.includes("validatePrebuiltFilePath(fsPath,rootPath,")) ||
        (contents.includes("TAR_ENTRY_INVALID") &&
          contents.includes("checksum failure") &&
          contents.includes("path is required"))
      ) {
        problem("forbidden module reference or known implementation");
      }
      if (!inOutput) {
        const sidecar = `${real}.nft.json`;
        try {
          lstatSync(sidecar);
          trace(sidecar);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            problem("unreadable dependency trace");
        }
      }
    } catch {
      problem("unreadable deployed file");
    }
  }
  const top = json(resolve(output, "config.json"));
  if (!object(top) || top.version !== 3 || !Array.isArray(top.routes))
    problem("unsupported output configuration");
  visit(resolve(output, "functions"), true);
  visit(output, true);
  if (!result.maps) problem("no valid function configurations");
  if (!result.traces) problem("no dependency traces");
  return result;
}
