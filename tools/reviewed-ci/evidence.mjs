// Read-only verifier for a future trusted gate. It cannot publish a check or change a run.
import { api, checkLive, repo, workflow } from "./policy.mjs";

const expectedJobs = [
  "preflight",
  "reviewed-checks",
  "reviewed-unit",
  "reviewed-build",
  "reviewed-phone",
  "reviewed-desktop",
  "confirm",
];
const checkout = "Open the trusted workflow revision";
function completeSteps(name, steps) {
  const expected =
    name === "preflight"
      ? [checkout, "Verify the approved inputs before requesting access"]
      : name === "confirm"
        ? ["Require every lane", checkout, "Recheck current PR and base on a fresh runner"]
        : [
            checkout,
            "Set up Node without caches",
            "Revalidate the exact commits and trusted inputs after approval",
            "Install from the trusted checkout only",
            "Confirm the target before opening it",
            "Open the exact reviewed tree without package access",
            "Run validation without credentials or exported builds",
          ];
  // GitHub adds runner setup, post-action and completion steps around the workflow steps.
  if (
    !Array.isArray(steps) ||
    !steps.every((step) => step.status === "completed" && step.conclusion === "success")
  )
    return false;
  const actual = steps.map((step) => step.name).filter((step) => expected.includes(step));
  return actual.length === expected.length && expected.every((step, i) => actual[i] === step);
}
function requireEvidence(ok) {
  if (!ok) throw new Error("Missing, untrusted or stale reviewed validation");
}
export function validateEvidence(binding, result) {
  const { run, definition, jobs, artifacts, approvals, pr, base } = result;
  checkLive(binding, pr, base);
  const {
    REVIEW_PR: number,
    REVIEW_HEAD: head,
    REVIEW_BASE: sha,
    REVIEW_MANIFESTS: hash,
  } = binding;
  requireEvidence(
    /^[0-9a-f]{40}$/.test(head) &&
      /^[0-9a-f]{40}$/.test(sha) &&
      head !== sha &&
      /^[0-9a-f]{64}$/.test(hash) &&
      sha === binding.REVIEW_WORKFLOW &&
      definition.state === "active" &&
      definition.path === workflow &&
      Number.isSafeInteger(definition.id) &&
      run.workflow_id === definition.id &&
      run.path === workflow &&
      run.id === Number(binding.REVIEW_RUN) &&
      Number.isSafeInteger(run.id) &&
      run.repository?.full_name === repo &&
      run.head_repository?.id === 1423512460 &&
      run.actor?.id === 42585558 &&
      run.triggering_actor?.id === 42585558 &&
      run.event === "workflow_dispatch" &&
      run.run_attempt === 1 &&
      run.head_branch === "develop" &&
      run.head_sha === sha &&
      run.display_title === ["Review", number, head, sha, hash].join(" ") &&
      run.status === "completed" &&
      run.conclusion === "success",
  );
  requireEvidence(
    jobs.total_count === expectedJobs.length &&
      jobs.jobs.length === expectedJobs.length &&
      expectedJobs.every((name) =>
        jobs.jobs.some(
          (job) =>
            job.name === name &&
            job.run_id === run.id &&
            job.head_sha === sha &&
            job.status === "completed" &&
            job.conclusion === "success" &&
            completeSteps(name, job.steps),
        ),
      ),
  );
  requireEvidence(artifacts.total_count === 0 && artifacts.artifacts.length === 0);
  // Approval must be recorded by GitHub for this run, not supplied in a job output.
  requireEvidence(
    Array.isArray(approvals) &&
      approvals.length > 0 &&
      approvals.every(
        (approval) =>
          approval.state === "approved" &&
          Number.isSafeInteger(approval.user?.id) &&
          approval.user.id !== run.actor.id &&
          approval.user.id === binding.reviewerId &&
          approval.environments?.some(
            (env) => env.name === "reviewed-package-ci" && env.id === binding.environmentId,
          ),
      ),
  );
}

export async function verifyEvidence(binding, read = api) {
  requireEvidence(
    /^[1-9][0-9]*$/.test(binding.REVIEW_RUN) &&
      /^[1-9][0-9]*$/.test(binding.REVIEW_PR) &&
      Number.isSafeInteger(binding.environmentId) &&
      binding.environmentId > 0 &&
      Number.isSafeInteger(binding.reviewerId) &&
      binding.reviewerId > 0 &&
      binding.reviewerId !== 42585558,
  );
  const get = (path) => read(path, binding);
  const path = "actions/runs/" + binding.REVIEW_RUN;
  const [definition, run, jobs, artifacts, approvals] = await Promise.all([
    get("actions/workflows/reviewed-package-ci.yml"),
    get(path),
    get(path + "/attempts/1/jobs?per_page=100"),
    get(path + "/artifacts"),
    get(path + "/approvals"),
  ]);
  const [pr, base] = await Promise.all([
    get("pulls/" + binding.REVIEW_PR),
    get("git/ref/heads/develop"),
  ]);
  validateEvidence(binding, { definition, run, jobs, artifacts, approvals, pr, base });
}
