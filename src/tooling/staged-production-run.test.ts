// The two things the workflow actually executes, run as processes: the CLI (scripts/staged-production.ts) and the deploy
// step's shell script, with a fake Vercel. Nothing here reaches the network.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ciJob, stepScript } from "./workflow-check";

const TOKEN = "tok_secret_value_123";
const OLD = "dpl_OLDdeployment0";
const SHA = "4544c8af40d7e7c0e0b5f39765c6f5e3aa4bc305";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "staged-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

function cli(mode: string, over: Record<string, string> = {}, status = 200) {
  const dir = scratch();
  // Only the child process uses this clock. Record completed poll delays so the test also
  // catches a missing await, a shorter watch window or a read after the failed job.
  const fake = `
    import { appendFileSync } from "node:fs";
    const trace = event => appendFileSync(process.env.TEST_TRACE, event + "\\n");
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms !== 5000) return schedule(callback, ms, ...args);
      return schedule(() => {
        trace("wait " + ms);
        callback(...args);
      }, 0);
    };
    globalThis.fetch = async (url) => {
      const alias = String(url).includes("/v4/aliases/");
      trace(alias ? "alias" : "deployment");
      return new Response(JSON.stringify(alias
        ? { alias: "packed-smart.vercel.app", deploymentId: "${OLD}" }
        : { id: "${OLD}", readyState: "READY", target: "production", meta: { releaseSha: "${SHA}" } }),
        { status: ${status} });
    };`;
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      `data:text/javascript,${encodeURIComponent(fake)}`,
      "scripts/staged-production.ts",
      mode,
    ],
    {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "test",
        TEST_TRACE: join(dir, "trace"),
        PRODUCTION_ALIAS: "packed-smart.vercel.app",
        VERCEL_ORG_ID: "team_AbC123",
        VERCEL_TOKEN: TOKEN,
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        ...over,
      },
    },
  );
  return {
    status: result.status,
    all: `${result.stdout}${result.stderr}`,
    trace: read(join(dir, "trace")),
    output: read(join(dir, "output")),
    summary: read(join(dir, "summary")),
  };
}

describe("scripts/staged-production.ts", () => {
  it("record writes the step outputs", () => {
    const result = cli("record");
    expect(result.status).toBe(0);
    expect(result.trace).toBe("alias\ndeployment\n");
    expect(result.output).toBe(`id=${OLD}\nsha=${SHA}\n`);
    expect(result.all).not.toContain(TOKEN);
  });

  it("record that cannot read exits 1 with no outputs", () => {
    const result = cli("record", {}, 500);
    expect(result.status).toBe(1);
    expect(result.trace).toBe("alias\n");
    expect(result.output).toBe("");
    expect(result.summary).toContain("Staged release: FAILED");
    expect(result.all).not.toContain(TOKEN);
  });

  it("verify after a failed deploy exits 1 without a ready report", () => {
    const result = cli("verify", { LIVE_BEFORE_ID: OLD, JOB_STATUS: "failure" });
    expect(result.status).toBe(1);
    expect(result.trace).toBe("alias\n" + "wait 5000\nalias\n".repeat(11));
    expect(result.summary).toContain(`still serves ${OLD}`);
    expect(result.summary).toContain("Do not promote.");
    expect(result.summary).not.toContain("READY FOR REVIEW");
  });
});

const script = stepScript(
  ciJob(readFileSync(join(".github", "workflows", "deploy-vercel.yml"), "utf8"), "deploy") ?? "",
  "- name: Deploy\n",
);

function deployStep(target: "production" | "preview", exit = 0) {
  const dir = scratch();
  const fake = join(dir, "vercel");
  writeFileSync(
    fake,
    `#!/bin/sh\necho "$@" >> "${dir}/args"\necho https://fake-abc.vercel.app\nexit ${exit}\n`,
  );
  chmodSync(fake, 0o755);
  // The flags GitHub uses for a `run:` step without an explicit shell.
  const result = spawnSync("bash", ["-e", "-c", script], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      NODE_ENV: "test",
      TARGET: target,
      GITHUB_SHA: SHA,
      VERCEL_TOKEN: TOKEN,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, "output"),
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
    },
  });
  return {
    status: result.status,
    args: read(join(dir, "args")).trim(),
    output: read(join(dir, "output")),
    summary: read(join(dir, "summary")),
  };
}

describe("the deploy step's script", () => {
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).stdout.trim();

  it("stages Production with --skip-domain and labels the commit and tree", () => {
    const result = deployStep("production");
    expect(result.status).toBe(0);
    expect(result.args).toBe(
      `deploy --prebuilt --prod --skip-domain --meta releaseSha=${SHA} --meta releaseTree=${tree} --token=${TOKEN}`,
    );
    expect(result.output).toBe(`tree=${tree}\nurl=https://fake-abc.vercel.app\n`);
  });

  it("deploys a Preview as before", () => {
    const result = deployStep("preview");
    expect(result.args).toBe(
      `deploy --prebuilt --target=preview --meta releaseSha=${SHA} --token=${TOKEN}`,
    );
    expect(result.output).toBe("url=https://fake-abc.vercel.app\n");
  });

  it.each(["production", "preview"] as const)(
    "keeps the failure and writes no URL when the %s deploy fails",
    (target) => {
      const result = deployStep(target, 7);
      expect(result.status).toBe(7);
      expect(result.output).not.toContain("url=");
      expect(result.summary).toBe("");
    },
  );
});
