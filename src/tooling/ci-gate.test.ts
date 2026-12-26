import { describe, expect, it } from "vitest";
import { ciVerdict, productionCiVerdict, type CiRun } from "./ci-gate";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const run = (changes: Partial<CiRun> = {}): CiRun => ({
  status: "completed",
  conclusion: "success",
  headSha: SHA,
  createdAt: "2026-10-19T10:00:00Z",
  databaseId: 1,
  ...changes,
});

describe("ciVerdict", () => {
  it("passes for a completed successful run on exactly this commit", () => {
    expect(ciVerdict([run()], SHA)).toEqual({ ok: true });
  });

  it("ignores case and surrounding space in the commit", () => {
    expect(ciVerdict([run()], `  ${SHA.toUpperCase()}\n`)).toEqual({ ok: true });
  });

  it.each([
    ["a failure", { conclusion: "failure" }, /ended failure/],
    ["a cancellation", { conclusion: "cancelled" }, /ended cancelled/],
    ["a skip", { conclusion: "skipped" }, /ended skipped/],
    ["a timeout", { conclusion: "timed_out" }, /ended timed_out/],
    ["no result", { conclusion: null }, /without a result/],
    ["a run still going", { status: "in_progress", conclusion: null }, /still running/],
    ["a run still queued", { status: "queued", conclusion: null }, /still running/],
  ])("refuses %s", (_name, changes, message) => {
    const verdict = ciVerdict([run(changes)], SHA);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok ? "" : verdict.reason).toMatch(message);
  });

  it("refuses a run on a different commit, and no runs at all", () => {
    expect(ciVerdict([run({ headSha: OTHER })], SHA)).toEqual({
      ok: false,
      reason: "CI has not run on this exact commit",
    });
    expect(ciVerdict([], SHA).ok).toBe(false);
  });

  it("refuses anything that is not a full SHA, so a short or empty one can never match", () => {
    for (const bad of ["", "abc123", SHA.slice(0, 39), `${SHA}0`, "not a sha"]) {
      const verdict = ciVerdict([run()], bad);
      expect(verdict.ok).toBe(false);
      expect(verdict.ok ? "" : verdict.reason).toMatch(/full 40-character SHA/);
    }
  });

  it("judges by the LATEST run on the commit: an old success does not rescue a newer failure, an old failure does not block a newer success", () => {
    const old = run({ createdAt: "2026-10-19T09:00:00Z" });
    const newer = run({ createdAt: "2026-10-19T11:00:00Z" });
    expect(ciVerdict([old, { ...newer, conclusion: "failure" }], SHA).ok).toBe(false);
    expect(ciVerdict([{ ...old, conclusion: "failure" }, newer], SHA).ok).toBe(true);
    expect(ciVerdict([newer, old], SHA).ok).toBe(true);
  });

  it("a newer run that has not finished blocks, whatever an older run said", () => {
    expect(
      ciVerdict(
        [
          run(),
          run({ createdAt: "2026-10-19T12:00:00Z", status: "in_progress", conclusion: null }),
        ],
        SHA,
      ).ok,
    ).toBe(false);
  });

  it("only other commits' runs never count, even if successful and newer", () => {
    expect(
      ciVerdict(
        [
          run({ createdAt: "2026-10-19T08:00:00Z", conclusion: "failure" }),
          run({ headSha: OTHER, createdAt: "2026-10-19T13:00:00Z" }),
        ],
        SHA,
      ).ok,
    ).toBe(false);
  });

  it("selects the higher ID for tied timestamps in either input order", () => {
    const old = run({ databaseId: 10, conclusion: "cancelled" });
    const newer = run({ databaseId: 11 });
    for (const runs of [
      [old, newer],
      [newer, old],
    ]) {
      expect(ciVerdict(runs, SHA)).toEqual({ ok: true });
    }
  });

  it.each([
    { conclusion: "cancelled" },
    { conclusion: "failure" },
    { status: "in_progress", conclusion: null },
    { status: "queued", conclusion: null },
  ])("rejects a newer non-success tied run in either order: %o", (changes) => {
    const old = run({ databaseId: 10 });
    const newer = run({ databaseId: 11, ...changes });
    for (const runs of [
      [old, newer],
      [newer, old],
    ]) {
      expect(ciVerdict(runs, SHA).ok).toBe(false);
    }
  });

  it("uses timestamp before ID and ignores newer runs on another head", () => {
    const later = run({ databaseId: 1, createdAt: "2026-10-19T11:00:00Z" });
    const earlier = run({ databaseId: 99, conclusion: "failure" });
    const other = run({
      headSha: OTHER,
      createdAt: "2026-10-19T12:00:00Z",
      conclusion: "failure",
    });
    for (const runs of [
      [earlier, later, other],
      [other, later, earlier],
    ]) {
      expect(ciVerdict(runs, SHA)).toEqual({ ok: true });
    }
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 10])(
    "rejects ambiguous tied IDs (%s)",
    (id) => {
      const first = run({ databaseId: 10 });
      const second = run({ databaseId: id as number });
      for (const runs of [
        [first, second],
        [second, first],
      ]) {
        expect(ciVerdict(runs, SHA).ok).toBe(false);
      }
    },
  );
});

describe("productionCiVerdict (#455)", () => {
  const push = run({ event: "push", headBranch: "main" });
  const newerPr = run({
    event: "pull_request",
    headBranch: "back-merge/v1",
    createdAt: "2026-10-19T11:00:00Z",
    databaseId: 2,
  });

  it.each([
    ["a green pull request run", newerPr],
    ["a pull request run from a branch named main", { ...newerPr, headBranch: "main" }],
    ["a green develop push run", { ...push, headBranch: "develop" }],
    ["a run with no event or branch", run()],
  ])("refuses %s on its own", (_name, only) => {
    expect(productionCiVerdict([only], SHA).ok).toBe(false);
  });

  it.each([
    ["failed", { conclusion: "failure" }, /ended failure/],
    ["running", { status: "in_progress", conclusion: null }, /still running/],
  ])("a newer green pull request run cannot mask a %s push run", (_name, state, message) => {
    const verdict = productionCiVerdict([{ ...push, ...state }, newerPr], SHA);
    expect(verdict.ok ? "" : verdict.reason).toMatch(message);
  });

  it("passes on a green main push run, whatever newer pull request runs say", () => {
    expect(productionCiVerdict([push, { ...newerPr, conclusion: "failure" }], SHA)).toEqual({
      ok: true,
    });
  });

  it("the newest push run on main still decides", () => {
    const rerun = { ...push, createdAt: newerPr.createdAt, databaseId: 3, conclusion: "failure" };
    expect(productionCiVerdict([push, rerun], SHA).ok).toBe(false);
  });
});
