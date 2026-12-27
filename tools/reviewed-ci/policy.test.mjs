import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkInputs,
  checkLive,
  checkTrees,
  digest,
  files,
  repo,
  treeInputs,
  verifyLive,
  workflow,
} from "./policy.mjs";
import { install } from "./install.mjs";
import { validateEvidence, verifyEvidence } from "./evidence.mjs";

const baseSha = "b".repeat(40);
const head = "a".repeat(40);
const read = (path) => readFileSync(path, "utf8");
const manifests = digest(read);
const env = {
  GITHUB_REPOSITORY: repo,
  GITHUB_REPOSITORY_ID: "1423512460",
  GITHUB_ACTOR_ID: "42585558",
  GITHUB_TRIGGERING_ACTOR: "C-Azzone416",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/develop",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF: repo + "/" + workflow + "@refs/heads/develop",
  GITHUB_WORKFLOW_SHA: baseSha,
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SHA: baseSha,
  REVIEW_PR: "27",
  REVIEW_HEAD: head,
  REVIEW_BASE: baseSha,
  REVIEW_WORKFLOW: baseSha,
  REVIEW_MANIFESTS: manifests,
};
const pr = {
  number: 27,
  state: "open",
  draft: false,
  merged: false,
  head: { sha: head, repo: { full_name: repo } },
  base: { ref: "develop", sha: baseSha, repo: { full_name: repo } },
};
const base = { ref: "refs/heads/develop", object: { sha: baseSha } };
test("bind to one owner-dispatched first attempt on a protected develop revision", async () => {
  await verifyLive(env, async (path) => (path === "pulls/27" ? pr : base));
  for (const key of Object.keys(env)) assert.throws(() => checkInputs({ ...env, [key]: "" }), key);
  for (const event of ["pull_request", "pull_request_target", "push", "workflow_run"])
    assert.throws(() => checkInputs({ ...env, GITHUB_EVENT_NAME: event }));
  for (const patch of [
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REF_PROTECTED: "false" },
    { REVIEW_WORKFLOW: head },
    { REVIEW_HEAD: baseSha },
    { REVIEW_HEAD: "1234567" },
    { GITHUB_ACTOR_ID: "10" },
    { REVIEW_PR: "../27" },
  ])
    assert.throws(() => checkInputs({ ...env, ...patch }));
  await assert.rejects(
    verifyLive(env, async () => {
      throw new Error("unavailable");
    }),
  );
});
test("reject drafts, closed, forked or moved targets, including base movement after approval", () => {
  for (const change of [
    { number: 26 },
    { draft: true },
    { state: "closed" },
    { merged: true },
    { head: { ...pr.head, repo: { full_name: "other/project" } } },
    { head: { ...pr.head, sha: baseSha } },
    { base: { ...pr.base, sha: head } },
    { base: { ...pr.base, ref: "main" } },
  ])
    assert.throws(() => checkLive(env, { ...pr, ...change }, base));
  assert.throws(() => checkLive(env, pr, { ...base, object: { sha: head } }));
});
test("reviewed inputs cover the entire npm configuration, both lockfiles and the absence of any private SDK package", () => {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert.equal(treeInputs(sha), manifests);
  for (const name of files)
    assert.notEqual(
      digest((path) => read(path) + (path === name ? " " : "")),
      manifests,
    );
  // The SDK is vendored source now: no @masra91 package, in any form, may come back into a reviewed install.
  const key = "node_modules/@masra91/framebriar";
  assert.equal(JSON.parse(read("package-lock.json")).packages[key], undefined);
  for (const entry of [
    {
      version: "0.4.1",
      resolved: "https://npm.pkg.github.com/download/@masra91/framebriar/0.4.1/abc",
    },
    { version: "0.4.1", resolved: "https://registry.npmjs.org/@masra91/framebriar/-/x.tgz" },
    { version: "0.4.1", link: true },
  ]) {
    const lock = JSON.parse(read("package-lock.json"));
    lock.packages[key] = { ...entry, integrity: "sha512-" + "A".repeat(86) + "==" };
    assert.throws(() =>
      digest((path) => (path === "package-lock.json" ? JSON.stringify(lock) : read(path))),
    );
  }
  const withDependency = JSON.parse(read("package.json"));
  withDependency.dependencies["@masra91/framebriar"] = "0.4.1";
  assert.throws(() =>
    digest((path) => (path === "package.json" ? JSON.stringify(withDependency) : read(path))),
  );
  assert.throws(() => digest((path) => (path === "package.json" ? "{" : read(path))));
});
test("candidate dependency changes and nonregular file trees cannot reach an install", () => {
  const list = files.map((name) => "100644 blob " + head + "\t" + name + "\0").join("");
  const fake =
    (extra = "", change = false, ancestry = true) =>
    (args) => {
      if (args[0] === "ls-tree") return list + extra;
      if (args[0] === "show")
        return read(args[1].slice(41)) + (change && args[1].startsWith(head) ? " " : "");
      assert.deepEqual(args, ["merge-base", "--is-ancestor", baseSha, head]);
      if (!ancestry) throw new Error("stale");
    };
  checkTrees(env, fake());
  for (const entry of [
    "120000 blob " + head + "\tpackage.json",
    "100644 blob " + head + "\tsrc/.npmrc",
    "100644 blob " + head + "\tnode_modules/a",
    "160000 commit " + head + "\tsubmodule",
  ])
    assert.throws(() => checkTrees(env, fake(entry)));
  assert.throws(() => checkTrees(env, fake("", true)));
  assert.throws(() => checkTrees(env, fake("", false, false)));
});
for (const exit of [0, 1, "timeout"])
  test("synthetic restricted install cleans temporary inputs on " + exit, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "install-contract-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const workspace = join(dir, "trusted");
    mkdirSync(join(workspace, "tools/vercel-cli"), { recursive: true });
    for (const name of files) copyFileSync(name, join(workspace, name));
    const marker = "synthetic-marker-only";
    const fixture = {
      ...env,
      PATH: "/unused",
      RUNNER_TEMP: dir,
      GITHUB_WORKSPACE: workspace,
      REVIEWED_PACKAGE_READ: marker,
      GH_TOKEN: "unrelated",
    };
    let called = 0;
    const fake = (cmd, args, opts) => {
      called++;
      assert.equal(cmd, "npm");
      assert.deepEqual(args, [
        "ci",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-progress",
      ]);
      assert.equal(opts.stdio, "ignore");
      assert.equal(opts.env.NODE_AUTH_TOKEN, marker);
      assert.equal(opts.env.GH_TOKEN, undefined);
      assert.equal(opts.env.REVIEWED_PACKAGE_READ, undefined);
      assert.equal(opts.env.HOME, opts.cwd);
      assert.deepEqual(readdirSync(opts.cwd).sort(), [
        "isolated.npmrc",
        "package-lock.json",
        "package.json",
      ]);
      assert(!read(opts.env.npm_config_userconfig).includes(marker));
      mkdirSync(opts.env.npm_config_cache);
      mkdirSync(join(opts.cwd, "node_modules"));
      return exit === "timeout" ? { status: null, error: new Error(marker) } : { status: exit };
    };
    assert.throws(() => install({ ...fixture, REVIEW_MANIFESTS: "0".repeat(64) }, fake));
    assert.throws(() => install({ ...fixture, REVIEWED_PACKAGE_READ: "" }, fake));
    assert.equal(called, 0);
    if (exit === 0) install(fixture, fake);
    else assert.throws(() => install(fixture, fake), /^Error: Private install failed$/);
    assert.equal(called, 1);
    assert.deepEqual(readdirSync(dir), ["trusted"]);
    assert.equal(existsSync(join(workspace, "node_modules")), exit === 0);
  });

const binding = { ...env, REVIEW_RUN: "57", environmentId: 91, reviewerId: 6 };
function evidence() {
  const template = read("tools/reviewed-ci/reviewed-package-ci.yml");
  const stepsFor = (name) => {
    const id = name.startsWith("reviewed-") ? "validate" : name;
    const section = template.split("\n  " + id + ":\n")[1].split(/\n  [a-z]+:\n/)[0];
    return [...section.matchAll(/^      - name: (.+)$/gm)].map((match) => ({
      name: match[1],
      status: "completed",
      conclusion: "success",
    }));
  };
  const names = [
    "preflight",
    "reviewed-checks",
    "reviewed-unit",
    "reviewed-build",
    "reviewed-phone",
    "reviewed-desktop",
    "confirm",
  ];
  return structuredClone({
    pr,
    base,
    definition: { id: 11, path: workflow, state: "active" },
    run: {
      id: 57,
      path: workflow,
      workflow_id: 11,
      repository: { full_name: repo },
      head_repository: { id: 1423512460 },
      actor: { id: 42585558 },
      triggering_actor: { id: 42585558 },
      event: "workflow_dispatch",
      run_attempt: 1,
      head_branch: "develop",
      head_sha: baseSha,
      display_title: ["Review", 27, head, baseSha, manifests].join(" "),
      status: "completed",
      conclusion: "success",
    },
    jobs: {
      total_count: names.length,
      jobs: names.map((name) => ({
        name,
        run_id: 57,
        head_sha: baseSha,
        status: "completed",
        conclusion: "success",
        steps: stepsFor(name),
      })),
    },
    artifacts: { total_count: 0, artifacts: [] },
    approvals: [
      {
        state: "approved",
        user: { id: 6 },
        environments: [{ id: 91, name: "reviewed-package-ci" }],
      },
    ],
  });
}
test("read-only evidence verifier requires trusted approval, every job and current refs", async () => {
  const { definition, run, jobs, artifacts, approvals } = evidence();
  const path = "actions/runs/57";
  const results = {
    "actions/workflows/reviewed-package-ci.yml": definition,
    [path]: run,
    [path + "/attempts/1/jobs?per_page=100"]: jobs,
    [path + "/artifacts"]: artifacts,
    [path + "/approvals"]: approvals,
    "pulls/27": pr,
    "git/ref/heads/develop": base,
  };
  await verifyEvidence(binding, async (path) => results[path]);
  await assert.rejects(
    verifyEvidence({ ...binding, reviewerId: 42585558 }, async (path) => results[path]),
  );
  for (const change of [
    (x) => (x.approvals = []),
    (x) => x.jobs.jobs[0].steps.pop(),
    (x) => x.jobs.jobs[1].steps.splice(1),
    (x) => x.jobs.jobs[2].steps.reverse(),
    (x) => x.jobs.jobs[3].steps.push(x.jobs.jobs[3].steps[0]),
    (x) => (x.jobs.jobs[4].steps.at(-1).name = "fake validation"),
    (x) => x.jobs.jobs[6].steps.shift(),
    (x) => (x.approvals[0].user.id = 42585558),
    (x) => (x.approvals[0].user.id = 7),
    (x) => (x.approvals[0].state = "rejected"),
    (x) => (x.approvals[0].environments[0].id = 1),
    (x) => x.definition.id++,
    (x) => (x.definition.path = "other"),
    (x) => x.run.actor.id++,
    (x) => x.run.run_attempt++,
    (x) => (x.run.display_title = "forged"),
    (x) => (x.run.head_sha = head),
    (x) => (x.pr.head.sha = baseSha),
    (x) => (x.base.object.sha = head),
    (x) => (x.run.conclusion = "failure"),
    (x) => x.jobs.jobs.pop(),
    (x) => (x.jobs.jobs[1].name = "preflight"),
    (x) => (x.jobs.jobs[2].steps[0].conclusion = "skipped"),
    (x) => (x.jobs.jobs[3].conclusion = "cancelled"),
    (x) => x.jobs.jobs[4].run_id++,
    (x) => x.artifacts.total_count++,
  ]) {
    const fixture = evidence();
    change(fixture);
    assert.throws(() => validateEvidence(binding, fixture));
  }
});
test("template is dormant, manual, read only and deploy-free with one trusted secret step", () => {
  const source = read("tools/reviewed-ci/reviewed-package-ci.yml");
  assert(!existsSync(workflow));
  assert.match(source, /on:\n  workflow_dispatch:/);
  assert.doesNotMatch(
    source,
    /pull_request|workflow_call|: write|deploy-vercel|vercel deploy|upload-artifact|actions\/cache|secrets: inherit/,
  );
  assert.match(source, /deployment: false/);
  assert.equal(source.match(/secrets\./g)?.length, 1);
  assert.match(
    source,
    /REVIEWED_PACKAGE_READ: .*secrets\.REVIEWED_PACKAGE_READ.*\n +run: node tools\/reviewed-ci\/install.mjs/,
  );
  assert(source.indexOf("install.mjs") < source.indexOf("git checkout --detach"));
  assert.equal(source.match(/persist-credentials: false/g)?.length, 3);
});
