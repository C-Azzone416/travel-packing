import { describe, expect, it } from "vitest";
import { runStaged } from "./staged-production";

const TOKEN = "tok_secret_value_123";
const TEAM = "team_AbC123";
const HOST = "travel-packing-abc123-c-azzone416s-projects.vercel.app";
const ALIAS = "packed-smart.vercel.app";
const NEW = "dpl_NEWdeployment1";
const OLD = "dpl_OLDdeployment0";
const SHA = "4544c8af40d7e7c0e0b5f39765c6f5e3aa4bc305";
const TREE = "26835af0510496da22af78be84f3c32dffa9508a";

type Answer = { status?: number; body?: unknown; throws?: Error };
type Call = { url: string; init: RequestInit };

const aliasOn = (id: unknown): Answer => ({ body: { alias: ALIAS, deploymentId: id } });
const live: Answer = {
  body: { id: OLD, readyState: "READY", target: "production", meta: { releaseSha: SHA } },
};
const staged = (over: Record<string, unknown> = {}): Answer => ({
  body: {
    id: NEW,
    url: HOST,
    readyState: "READY",
    readySubstate: "STAGED",
    target: "production",
    meta: { releaseSha: SHA, releaseTree: TREE },
    ...over,
  },
});

/** The alias answers come in order (the last repeats); a deployment lookup by id is the live one, by host the staged one. */
function fakeVercel(aliases: Answer[], stagedAnswer: Answer = staged(), liveAnswer = live) {
  const calls: Call[] = [];
  let reads = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const answer = url.includes("/v4/aliases/")
      ? aliases[Math.min(reads++, aliases.length - 1)]
      : url.includes(HOST)
        ? stagedAnswer
        : liveAnswer;
    if (answer.throws) throw answer.throws;
    return new Response(answer.body === undefined ? "not json" : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
    });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const base = { PRODUCTION_ALIAS: ALIAS, VERCEL_ORG_ID: TEAM, VERCEL_TOKEN: TOKEN };
const verifyEnv = {
  ...base,
  LIVE_BEFORE_ID: OLD,
  LIVE_BEFORE_SHA: SHA,
  JOB_STATUS: "success",
  DEPLOY_URL: `https://${HOST}`,
  GITHUB_SHA: SHA,
  RELEASE_TREE: TREE,
};
const fast = { attempts: 3, delayMs: 0, sleep: async () => {} };
const verify = (vercel: ReturnType<typeof fakeVercel>, over: Record<string, string> = {}) =>
  runStaged("verify", { ...verifyEnv, ...over }, vercel.fetcher, fast);
const readOnly = (calls: Call[]) =>
  calls.every(
    ({ url, init }) =>
      url.startsWith("https://api.vercel.com/v") &&
      init.method === "GET" &&
      init.redirect === "error" &&
      init.signal instanceof AbortSignal &&
      !/promote|rollback/.test(url),
  );

describe("record", () => {
  it("records the live deployment and its release, reading only", async () => {
    const vercel = fakeVercel([aliasOn(OLD)]);
    const result = await runStaged("record", base, vercel.fetcher);
    expect(result.outputs).toEqual([`id=${OLD}`, `sha=${SHA}`]);
    expect(readOnly(vercel.calls)).toBe(true);
  });

  it.each([
    [{ githubCommitSha: TREE }, TREE],
    [{ releaseSha: SHA, githubCommitSha: TREE }, SHA],
    [{}, "unlabelled"],
  ])("names the live release from %o", async (meta, sha) => {
    const vercel = fakeVercel([aliasOn(OLD)], staged(), {
      body: { id: OLD, readyState: "READY", target: "production", meta },
    });
    const result = await runStaged("record", base, vercel.fetcher);
    expect(result.outputs).toEqual([`id=${OLD}`, `sha=${sha}`]);
  });

  it.each<[string, Answer[], Answer]>([
    ["no deployment on the address", [aliasOn(undefined)], live],
    ["an empty id", [aliasOn("")], live],
    ["an API error", [{ status: 500, body: {} }], live],
    ["a redirect", [{ throws: new TypeError("redirect mode is set to error") }], live],
    ["a timeout", [{ throws: new DOMException("timed out", "TimeoutError") }], live],
    ["an unreadable live deployment", [aliasOn(OLD)], { status: 404, body: {} }],
    ["a live Preview", [aliasOn(OLD)], { body: { id: OLD, readyState: "READY" } }],
  ])("fails with no outputs on %s", async (_name, aliases, liveAnswer) => {
    const vercel = fakeVercel(aliases, staged(), liveAnswer);
    await expect(runStaged("record", base, vercel.fetcher)).rejects.toThrow();
  });
});

describe("verify", () => {
  it("reports ready, with the HTTP check pending and nothing promoted", async () => {
    const vercel = fakeVercel([aliasOn(OLD)]);
    const report = (await verify(vercel)).lines.join("\n");
    expect(report).toContain("READY FOR REVIEW, NOT LIVE");
    expect(report).toContain("HTTP app check: PENDING (owner)");
    expect(report).toContain(`Rollback target: ${OLD}`);
    expect(report).toContain(`Staged: https://${HOST} (${NEW})`);
    expect(report).not.toContain("PASSED");
    expect(report).not.toContain(TOKEN);
    expect(readOnly(vercel.calls)).toBe(true);
    // Nothing is sent to the staged app itself.
    expect(vercel.calls.some((call) => call.url.startsWith(`https://${HOST}`))).toBe(false);
  });

  it.each(["failure", "cancelled", ""])(
    "never reports ready when the job is '%s', and still proves the address unchanged",
    async (status) => {
      const vercel = fakeVercel([aliasOn(OLD)]);
      await expect(verify(vercel, { JOB_STATUS: status, DEPLOY_URL: "" })).rejects.toThrow(
        `nothing is ready. The public address still serves ${OLD}`,
      );
      expect(vercel.calls).toHaveLength(fast.attempts);
    },
  );

  it.each<[string, Answer[]]>([
    ["at once", [aliasOn(NEW)]],
    ["late, inside the watch window", [aliasOn(OLD), aliasOn(OLD), aliasOn(NEW)]],
    ["on the last read", [aliasOn(OLD), aliasOn(OLD), aliasOn(OLD), aliasOn(NEW)]],
  ])("fails loudly when the live address changes %s", async (_name, aliases) => {
    await expect(verify(fakeVercel(aliases))).rejects.toThrow("LIVE CHANGED");
  });

  it("reports a moved address ahead of a failed job", async () => {
    await expect(
      verify(fakeVercel([aliasOn(OLD), aliasOn(NEW)]), { JOB_STATUS: "failure" }),
    ).rejects.toThrow("LIVE CHANGED");
  });

  it.each<[string, Answer]>([
    ["errors", { status: 500, body: {} }],
    ["is not JSON", {}],
    ["does not answer", { throws: new Error("socket closed") }],
    ["has no id", aliasOn(undefined)],
  ])("is not safe when the live read after staging %s", async (_name, after) => {
    const vercel = fakeVercel([aliasOn(OLD), aliasOn(OLD), aliasOn(OLD), after]);
    await expect(verify(vercel)).rejects.toThrow(/alias API/);
  });

  it.each(["", "undefined", "dpl_"])(
    "rejects the unrecorded live id '%s' without comparing it to anything",
    async (id) => {
      const vercel = fakeVercel([aliasOn(id)]);
      await expect(verify(vercel, { LIVE_BEFORE_ID: id })).rejects.toThrow("not recorded");
      expect(vercel.calls).toHaveLength(0);
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["no id", { id: "" }],
    ["the live id", { id: OLD }],
    ["another URL", { url: "other.vercel.app" }],
    ["not ready", { readyState: "BUILDING" }],
    ["unknown state", { readyState: undefined }],
    ["a Preview", { target: null }],
    ["already promoted", { readySubstate: "PROMOTED" }],
    ["another commit", { meta: { releaseSha: TREE, releaseTree: TREE } }],
    ["another tree", { meta: { releaseSha: SHA, releaseTree: SHA } }],
    ["no labels", { meta: null }],
  ])("refuses a staged deployment with %s", async (_name, over) => {
    await expect(verify(fakeVercel([aliasOn(OLD)], staged(over)))).rejects.toThrow();
  });

  it.each([
    ["DEPLOY_URL", ""],
    ["DEPLOY_URL", `https://${ALIAS}`],
    ["GITHUB_SHA", ""],
    ["RELEASE_TREE", ""],
  ])("refuses %s = '%s'", async (name, value) => {
    await expect(verify(fakeVercel([aliasOn(OLD)]), { [name]: value })).rejects.toThrow();
  });

  it("refuses an unknown mode", async () => {
    await expect(runStaged("promote", base)).rejects.toThrow("usage");
  });
});
