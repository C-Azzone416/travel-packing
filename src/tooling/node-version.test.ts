import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The vendored Framebriar SDK source (vendor/framebriar/PROVENANCE.json pin) comes from a package whose engines are
// ^22.23.4 || ^24.22.1 || ^26.12.1. This app stays on Node 22, so its floor is the 22 line's floor and nothing older may
// satisfy `.nvmrc`, `engines` or the lock root.
const FLOOR = [22, 23, 4] as const;
const exact = /^(\d+)\.(\d+)\.(\d+)$/;
const text = (path: string) => readFileSync(path, "utf8");
const pkg = JSON.parse(text("package.json")) as { engines: { node: string } };
const lock = JSON.parse(text("package-lock.json")) as {
  packages: Record<string, { engines?: { node?: string } }>;
};
const atLeast = (v: readonly number[], floor: readonly number[]) => {
  for (let i = 0; i < 3; i += 1) if (v[i] !== floor[i]) return v[i] > floor[i];
  return true;
};

describe("the Node version every workflow installs", () => {
  const pinned = text(".nvmrc").trim();

  it("is one exact release at or above the SDK's 22 floor", () => {
    const m = exact.exec(pinned);
    expect(m, `.nvmrc must be an exact x.y.z, got "${pinned}"`).not.toBeNull();
    const v = [Number(m?.[1]), Number(m?.[2]), Number(m?.[3])];
    expect(v[0]).toBe(FLOOR[0]);
    expect(atLeast(v, FLOOR)).toBe(true);
  });

  it("satisfies the engines range, whose lower bound is exactly the floor", () => {
    expect(pkg.engines.node).toBe(`>=${FLOOR.join(".")} <23`);
    expect(lock.packages[""].engines?.node).toBe(pkg.engines.node);
  });

  it("is the only Node source: every setup-node reads .nvmrc, never a loose version", () => {
    const files = [
      ...readdirSync(".github/workflows").map((n) => join(".github/workflows", n)),
      "tools/reviewed-ci/reviewed-package-ci.yml",
    ];
    for (const file of files) {
      const yaml = text(file);
      const setups = yaml.match(/uses: actions\/setup-node@/g) ?? [];
      const reads = yaml.match(/^\s+node-version-file: \.nvmrc$/gm) ?? [];
      expect(reads.length, file).toBe(setups.length);
      expect(yaml, file).not.toMatch(/^\s+node-version:/m);
    }
  });
});
