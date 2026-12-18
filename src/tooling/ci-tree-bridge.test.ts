/* eslint-disable @typescript-eslint/no-explicit-any -- fake GitHub payloads are loose JSON that each test edits in place */
import { describe, expect, it } from "vitest";
import { REQUIRED_JOBS, githubApi, verify, type Api } from "../../scripts/ci-tree-bridge.mjs";

const REPO = "o/r";
const sha = (c: string) => c.repeat(40);
const [HEAD, MAIN, MERGE, TREE, DEV, OLD] = [
  sha("a"),
  sha("b"),
  sha("c"),
  sha("d"),
  sha("e"),
  sha("f"),
];

/** A fake GitHub holding one valid situation; each test breaks one fact. */
function world() {
  const run = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    workflow_id: 7,
    path: ".github/workflows/ci.yml",
    event: "push",
    head_branch: "develop",
    head_sha: DEV,
    status: "completed",
    conclusion: "success",
    created_at: "2026-01-02T00:00:00Z",
    run_attempt: 1,
    repository: { id: 1 },
    head_repository: { id: 1 },
    head_commit: { id: DEV, tree_id: TREE },
    ...extra,
  });
  const w = {
    pr: {
      state: "open",
      draft: false,
      merge_commit_sha: MERGE,
      head: { sha: HEAD, repo: { id: 1, full_name: REPO } },
      base: { ref: "main", repo: { id: 1, full_name: REPO } },
    } as Record<string, any>,
    mainTip: MAIN,
    developTip: DEV,
    merge: { parents: [{ sha: MAIN }, { sha: HEAD }], tree: { sha: TREE } } as Record<string, any>,
    headTree: TREE,
    workflow: { id: 7, path: ".github/workflows/ci.yml" } as Record<string, any>,
    runs: [run(100)] as Record<string, any>[],
    jobs: REQUIRED_JOBS.map((name) => ({
      name,
      run_id: 100,
      head_sha: DEV,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
    })) as Record<string, any>[],
    compare: "ahead",
    calls: [] as string[],
    onCall: ((): void => {}) as (path: string) => void,
  };
  const api: Api = async (path) => {
    w.calls.push(path);
    w.onCall(path);
    return structuredClone(await answer(path)); // a fresh copy per call, like the network
  };
  const answer: Api = async (path) => {
    const pages = path.match(/\/runs\?.*page=(\d+)/);
    if (pages) return { workflow_runs: w.runs.slice((+pages[1] - 1) * 100, +pages[1] * 100) };
    if (path.endsWith("/pulls/5")) return w.pr;
    if (path.endsWith("/git/ref/heads/main")) return { object: { sha: w.mainTip } };
    if (path.endsWith("/git/ref/heads/develop")) return { object: { sha: w.developTip } };
    if (path.endsWith(`/git/commits/${MERGE}`)) return w.merge;
    if (path.endsWith(`/git/commits/${HEAD}`)) return { tree: { sha: w.headTree } };
    if (path.endsWith("/workflows/ci.yml")) return w.workflow;
    if (/\/runs\/\d+\/jobs\?filter=latest&per_page=100$/.test(path))
      return { total_count: w.jobs.length, jobs: w.jobs };
    if (/\/actions\/runs\/\d+$/.test(path))
      return w.runs.find((r) => path.endsWith(`/${r.id}`)) ?? Promise.reject(new Error("404"));
    if (path.includes("/compare/")) return { status: w.compare };
    if (path === `/repos/${REPO}`) return { id: 1, full_name: REPO };
    throw new Error(`unmocked ${path}`);
  };
  const env: Record<string, string> = {
    GITHUB_REPOSITORY: REPO,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_BASE_REF: "main",
    GITHUB_SHA: MERGE,
  };
  const event = {
    repository: { full_name: REPO },
    pull_request: {
      number: 5,
      head: { sha: HEAD, repo: { full_name: REPO } },
      base: { ref: "main", repo: { full_name: REPO } },
    },
  };
  return { w, api, env, event, run, go: () => verify({ env, event, api }) };
}

describe("ci tree bridge", () => {
  it("accepts a tree that a full develop push run validated, after reading everything from the API", async () => {
    const { go, w } = world();
    await expect(go()).resolves.toMatch(/validated by full develop push run 100/);
    expect(w.calls.filter((c) => c.endsWith("/pulls/5"))).toHaveLength(2); // decided, then rechecked
  });

  it.each<[string, (x: ReturnType<typeof world>) => void, RegExp]>([
    ["a push event", (x) => (x.env.GITHUB_EVENT_NAME = "push"), /only for pull requests into main/],
    [
      "base develop",
      (x) => (x.env.GITHUB_BASE_REF = "develop"),
      /only for pull requests into main/,
    ],
    [
      "a forged event repository",
      (x) => (x.event.repository.full_name = "evil/r"),
      /forged or foreign/,
    ],
    [
      "a forged event head repository",
      (x) => (x.event.pull_request.head.repo.full_name = "evil/r"),
      /forged or foreign/,
    ],
    [
      "a fork head in the API",
      (x) => (x.w.pr.head.repo = { id: 2, full_name: "evil/r" }),
      /fork or foreign/,
    ],
    ["a draft", (x) => (x.w.pr.draft = true), /not a draft/],
    ["a closed pull request", (x) => (x.w.pr.state = "closed"), /open/],
    ["a stale head", (x) => (x.event.pull_request.head.sha = OLD), /head moved/],
    ["a stale merge ref", (x) => (x.env.GITHUB_SHA = OLD), /merge ref is stale/],
    ["a merge ref not yet computed", (x) => (x.w.pr.merge_commit_sha = null), /merge ref is stale/],
    ["main moved past the merge ref", (x) => (x.w.mainTip = OLD), /parents/],
    [
      "merge parents in the wrong order",
      (x) => x.w.merge.parents.reverse(),
      /parents \[current main tip, this head\]/,
    ],
    ["a third merge parent", (x) => x.w.merge.parents.push({ sha: OLD }), /parents/],
    ["a malformed run timestamp", (x) => (x.w.runs[0].created_at = "soon"), /newest-first/],
    ["a malformed run id on the matching run", (x) => (x.w.runs[0].id = "100"), /trusted origin/],
    ["a merge that changes the tree", (x) => (x.w.merge.tree.sha = OLD), /change the head's tree/],
    [
      "no run for the tree",
      (x) => (x.w.runs[0].head_commit.tree_id = OLD),
      /merge it to develop first/,
    ],
    ["a run on main", (x) => (x.w.runs[0].head_branch = "main"), /trusted origin/],
    ["a pull_request run", (x) => (x.w.runs[0].event = "pull_request"), /trusted origin/],
    [
      "another workflow file",
      (x) => (x.w.runs[0].path = ".github/workflows/evil.yml"),
      /trusted origin/,
    ],
    ["another workflow id", (x) => (x.w.runs[0].workflow_id = 8), /trusted origin/],
    ["a fork's run", (x) => (x.w.runs[0].head_repository.id = 2), /trusted origin/],
    [
      "a run whose commit differs from its head",
      (x) => (x.w.runs[0].head_commit.id = OLD),
      /trusted origin/,
    ],
    [
      "an unexpected ci.yml path",
      (x) => (x.w.workflow.path = ".github/workflows/x.yml"),
      /not the expected workflow/,
    ],
    ["a failed run", (x) => (x.w.runs[0].conclusion = "failure"), /failure/],
    ["a cancelled run", (x) => (x.w.runs[0].conclusion = "cancelled"), /cancelled/],
    [
      "a running run",
      (x) => ((x.w.runs[0].status = "in_progress"), (x.w.runs[0].conclusion = null)),
      /in_progress/,
    ],
    ["a missing job", (x) => x.w.jobs.pop(), /incomplete|missing/],
    [
      "a skipped (reused) heavy job",
      (x) => (x.w.jobs.find((j) => j.name === "unit")!.conclusion = "skipped"),
      /skipped/,
    ],
    [
      "a failed phone e2e",
      (x) => (x.w.jobs.find((j) => j.name === "e2e (phone)")!.conclusion = "failure"),
      /e2e \(phone\)/,
    ],
    [
      "a duplicated job",
      (x) => (x.w.jobs.push({ ...x.w.jobs[3] }), void 0),
      /incomplete|duplicated/,
    ],
    ["a job from another run", (x) => (x.w.jobs[0].run_id = 99), /another run/],
    ["a job from another attempt", (x) => (x.w.jobs[0].run_attempt = 2), /another run or attempt/],
    ["a validated commit outside develop's history", (x) => (x.w.compare = "diverged"), /history/],
  ])("rejects %s", async (_name, change, why) => {
    const x = world();
    change(x);
    await expect(x.go()).rejects.toThrow(why);
  });

  it("a newer failed run of the same tree wins, even at the same second (higher id)", async () => {
    const x = world();
    x.w.runs = [x.run(101, { conclusion: "failure" }), x.run(100)];
    await expect(x.go()).rejects.toThrow(/101.*failure/);
    x.w.runs = [x.run(100, { conclusion: "failure" }), x.run(101)]; // the higher id passes, an older failure is history
    x.w.jobs.forEach((job) => (job.run_id = 101));
    await expect(x.go()).resolves.toMatch(/run 101/);
  });

  it("a newer failure by timestamp beats an older success with a higher id", async () => {
    const x = world();
    x.w.runs = [
      x.run(5, { created_at: "2026-01-03T00:00:00Z", conclusion: "failure" }),
      x.run(100),
    ];
    await expect(x.go()).rejects.toThrow(/run 5 for this tree is completed\/failure/);
  });

  it("looks past a page of other trees to find newer matches, and gives up at the page limit", async () => {
    const other = (i: number) =>
      world().run(1000 + i, {
        head_commit: { id: DEV, tree_id: OLD },
        created_at: "2026-01-05T00:00:00Z",
      });
    const x = world();
    x.w.runs = [...Array.from({ length: 100 }, (_, i) => other(i)), x.run(100)];
    await expect(x.go()).resolves.toMatch(/run 100/);
    const y = world();
    y.w.runs = Array.from({ length: 1001 }, (_, i) => other(i));
    await expect(y.go()).rejects.toThrow(/search limit/);
  });

  it("rejects a run list that is not newest-first", async () => {
    const x = world();
    x.w.runs = [
      x.run(1, { created_at: "2026-01-01T00:00:00Z" }),
      x.run(2, { created_at: "2026-01-02T00:00:00Z" }),
    ];
    await expect(x.go()).rejects.toThrow(/newest-first/);
  });

  it.each<[string, (x: ReturnType<typeof world>) => void]>([
    [
      "the head moves",
      (x) => (x.w.onCall = (p) => p.includes("/runs/100/jobs") && (x.w.pr.head.sha = OLD)),
    ],
    [
      "main moves",
      (x) => (x.w.onCall = (p) => p.includes("/runs/100/jobs") && (x.w.mainTip = OLD)),
    ],
    [
      "the run gets another attempt",
      (x) => (x.w.onCall = (p) => p.includes("/compare/") && (x.w.runs[0].run_attempt = 2)),
    ],
    [
      "the run is changed",
      (x) => (x.w.onCall = (p) => p.includes("/compare/") && (x.w.runs[0].conclusion = "failure")),
    ],
  ])("rejects when %s between the decision and the final recheck", async (_n, arrange) => {
    const x = world();
    arrange(x);
    await expect(x.go()).rejects.toThrow();
  });

  it("fails closed on an API error", async () => {
    const x = world();
    await expect(
      verify({ env: x.env, event: x.event, api: async () => Promise.reject(new Error("503")) }),
    ).rejects.toThrow("503");
  });

  it("githubApi sends only the read token to api.github.com, never follows a redirect, and rejects non-2xx", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const reply = (status: number) =>
      (async (url: string, init: RequestInit) => (
        seen.push({ url, init }),
        new Response("{}", { status })
      )) as unknown as typeof fetch;
    await githubApi("tok", reply(200))("/repos/o/r");
    expect(seen[0].url).toBe("https://api.github.com/repos/o/r");
    expect(seen[0].init.redirect).toBe("error");
    expect((seen[0].init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    await expect(githubApi("tok", reply(404))("/x")).rejects.toThrow(/404/);
  });
});
