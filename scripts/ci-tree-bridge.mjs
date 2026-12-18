// #455 evidence bridge for pull requests to `main`. Dependency-free (Node builtins and fetch), credential-free: it reads GitHub with
// the read-only workflow token and nothing else. It passes only when the pull request's tree (the head AND the merge-ref commit,
// which must be identical) is the tree of a COMPLETED, SUCCESSFUL, FULL `ci.yml` push run on `develop` in this repository.
// Evidence is read from GitHub's API, never from the pull request's own outputs or claims. One pass, no retries, no polling:
// any API failure, pagination limit or ambiguity is a rejection.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://api.github.com"; // fixed: the token is never sent anywhere else
const WORKFLOW_PATH = ".github/workflows/ci.yml";
const SHA = /^[0-9a-f]{40}$/;
const PAGE = 100;
const MAX_PAGES = 10;
// The full-mode jobs of a develop push run. A skipped (reused) heavy job is not evidence, and `deploy` is covered by the run's own
// conclusion (a failed Preview deploy keeps the run red).
export const REQUIRED_JOBS = [
  "mode",
  "scan",
  "checks",
  "unit",
  "build",
  "e2e-build",
  "e2e (phone)",
  "e2e (desktop)",
  "ci",
];

export class Reject extends Error {}
const need = (ok, why) => {
  if (!ok) throw new Reject(why);
};
const isId = (n) => Number.isSafeInteger(n) && n > 0;

/** Read-only GET with a time limit; a non-2xx response or a bad body is a rejection. */
export function githubApi(token, fetchImpl = fetch) {
  return async (path) => {
    const res = await fetchImpl(API + path, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    need(res.ok, `GitHub API ${path} answered ${res.status}`);
    return res.json();
  };
}

/** The pull request, its merge-ref commit and the `main` tip, bound together. Called twice: once to decide, once before accepting. */
async function snapshot({ repo, number, event, env, api }) {
  const pr = await api(`/repos/${repo}/pulls/${number}`);
  need(
    pr.state === "open" && pr.draft === false,
    "the pull request must be open and not a draft (a draft is red on purpose)",
  );
  need(
    pr.base?.ref === "main" && pr.base.repo?.full_name === repo,
    "the base must be main in this repository",
  );
  need(
    pr.head?.repo?.full_name === repo && pr.head.repo.id === pr.base.repo.id,
    "a fork or foreign head repository gets no evidence",
  );
  const head = pr.head.sha;
  need(
    SHA.test(head) && head === event.pull_request.head.sha,
    "the head moved since this run started: rerun on the new head",
  );
  need(
    SHA.test(pr.merge_commit_sha ?? "") && pr.merge_commit_sha === env.GITHUB_SHA,
    "the merge ref is stale or still being computed",
  );
  const mainTip = (await api(`/repos/${repo}/git/ref/heads/main`)).object?.sha;
  need(SHA.test(mainTip ?? ""), "main's tip is unreadable");
  const merge = await api(`/repos/${repo}/git/commits/${pr.merge_commit_sha}`);
  need(
    merge.parents?.length === 2 &&
      merge.parents[0].sha === mainTip &&
      merge.parents[1].sha === head,
    "the merge commit must have exactly the parents [current main tip, this head]",
  );
  const headTree = (await api(`/repos/${repo}/git/commits/${head}`)).tree?.sha;
  need(
    SHA.test(headTree ?? "") && headTree === merge.tree?.sha,
    "the merge would change the head's tree: update the branch and validate that tree on develop",
  );
  return { head, merge: pr.merge_commit_sha, mainTip, tree: headTree };
}

/** The latest develop push run of ci.yml whose tree is `tree`, which must be a completed full success. */
async function evidenceFor({ repo, tree, api }) {
  const workflow = await api(`/repos/${repo}/actions/workflows/ci.yml`);
  need(workflow.path === WORKFLOW_PATH && isId(workflow.id), "ci.yml is not the expected workflow");
  const repository = await api(`/repos/${repo}`);
  need(
    isId(repository.id) && repository.full_name === repo,
    "the repository identity is unreadable",
  );
  const matches = [];
  let last = Infinity;
  let settled = false;
  for (let page = 1; page <= MAX_PAGES && !settled; page++) {
    const { workflow_runs: runs } = await api(
      `/repos/${repo}/actions/workflows/ci.yml/runs?event=push&branch=develop&exclude_pull_requests=true&per_page=${PAGE}&page=${page}`,
    );
    need(Array.isArray(runs), "the run list is unreadable");
    for (const run of runs) {
      const created = Date.parse(run.created_at);
      need(created <= last, "the run list is not newest-first; cannot bound the search");
      last = created;
      if (run.head_commit?.tree_id !== tree) continue;
      need(
        run.event === "push" &&
          run.head_branch === "develop" &&
          run.path === WORKFLOW_PATH &&
          run.workflow_id === workflow.id &&
          run.repository?.id === repository.id &&
          run.head_repository?.id === repository.id &&
          SHA.test(run.head_sha) &&
          run.head_commit.id === run.head_sha &&
          isId(run.id),
        `run ${run.id} matches the tree but not the trusted origin (push on develop, ci.yml, this repository)`,
      );
      matches.push(run);
    }
    const newest = Math.max(...matches.map((run) => Date.parse(run.created_at)));
    settled = runs.length < PAGE || (matches.length > 0 && last < newest); // strictly older than every match: nothing newer can follow
  }
  // The list is newest-first (checked above), so a match plus one strictly older run proves no newer entry was missed; only a search
  // that cannot establish that fails. Old history beyond the first pages never matters while the newest matching run is near the top.
  need(
    settled,
    "the run list is longer than the search limit before the newest matching run was established",
  );
  need(
    matches.length > 0,
    "no develop push run of ci.yml has this tree: merge it to develop first",
  );
  matches.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
  need(new Set(matches.map((run) => run.id)).size === matches.length, "the run list repeats a run");
  const [latest] = matches; // newest by created_at, equal timestamps broken by the higher run id
  need(
    latest.status === "completed" && latest.conclusion === "success",
    `the latest run ${latest.id} for this tree is ${latest.status}/${latest.conclusion}`,
  );
  return latest;
}

/** The latest attempt of the run: every required job succeeded (none skipped, none reused), nothing duplicated. */
async function checkJobs({ repo, run, api }) {
  const { total_count: total, jobs } = await api(
    `/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest&per_page=${PAGE}`,
  );
  need(Array.isArray(jobs) && total === jobs.length, "the job list is incomplete");
  for (const name of REQUIRED_JOBS) {
    const found = jobs.filter((job) => job.name === name);
    need(found.length === 1, `job "${name}" is ${found.length ? "duplicated" : "missing"}`);
    const [job] = found;
    need(
      job.run_id === run.id && job.head_sha === run.head_sha && job.run_attempt === run.run_attempt,
      `job "${name}" belongs to another run or attempt`,
    );
    need(
      job.status === "completed" && job.conclusion === "success",
      `job "${name}" is ${job.conclusion ?? job.status}, not success`,
    );
  }
}

/** Throws Reject unless the pull request carries exactly validated develop content. Returns a one-line summary. */
export async function verify({ env, event, api }) {
  const repo = env.GITHUB_REPOSITORY ?? "";
  need(/^[\w.-]+\/[\w.-]+$/.test(repo), "GITHUB_REPOSITORY is unreadable");
  need(
    env.GITHUB_EVENT_NAME === "pull_request" && env.GITHUB_BASE_REF === "main",
    "the bridge runs only for pull requests into main",
  );
  need(
    event.repository?.full_name === repo &&
      event.pull_request?.base?.repo?.full_name === repo &&
      event.pull_request.head?.repo?.full_name === repo,
    "forged or foreign event metadata",
  );
  const number = event.pull_request.number;
  need(
    isId(number) && event.pull_request.base.ref === "main",
    "the event does not describe a pull request into main",
  );
  const input = { repo, number, event, env, api };
  const before = await snapshot(input);
  const run = await evidenceFor({ repo, tree: before.tree, api });
  await checkJobs({ repo, run, api });
  const developTip = (await api(`/repos/${repo}/git/ref/heads/develop`)).object?.sha;
  need(SHA.test(developTip ?? ""), "develop's tip is unreadable");
  const compare = await api(`/repos/${repo}/compare/${run.head_sha}...${developTip}`);
  need(
    ["ahead", "identical"].includes(compare.status),
    "the validated commit is no longer in develop's history",
  );
  // Fresh recheck before accepting: nothing moved, and the evidence run is still the same completed success.
  need(
    JSON.stringify(await snapshot(input)) === JSON.stringify(before),
    "the pull request, merge ref or main moved during the check",
  );
  const again = await api(`/repos/${repo}/actions/runs/${run.id}`);
  need(
    again.id === run.id &&
      again.run_attempt === run.run_attempt &&
      again.status === "completed" &&
      again.conclusion === "success" &&
      again.head_commit?.tree_id === before.tree,
    "the evidence run or its attempt changed during the check",
  );
  return `tree ${before.tree} (head ${before.head}) was validated by full develop push run ${run.id} on ${run.head_sha}`;
}

async function main() {
  try {
    need(process.env.GH_TOKEN, "no read-only token");
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
    const line = await verify({ env: process.env, event, api: githubApi(process.env.GH_TOKEN) });
    console.log(`ci tree bridge: ok: ${line}`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `ci tree bridge: ${line}\n`);
  } catch (error) {
    console.error(
      `::error::ci tree bridge: ${error instanceof Reject ? error.message : `unexpected failure: ${error}`}`,
    );
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
