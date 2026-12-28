// Contract checks for the GitHub Actions workflows (#20), complementing actionlint (which checks syntax and expressions).
// Plain text scans, no YAML parser: every rule here is one that must hold line by line. Messages never print file
// contents beyond a line number.

import ciRunContract from "./ci-run-contract.json" with { type: "json" };

/** Every `uses:` must name a full commit SHA (a tag or branch can be moved); local `./` actions are fine. */
export function unpinnedActions(workflow: string): string[] {
  const problems: string[] = [];
  workflow.split("\n").forEach((line, index) => {
    const match = /^\s*(?:-\s*)?uses:\s*(\S+)/.exec(line);
    if (!match) return;
    const ref = match[1];
    if (ref.startsWith("./")) return;
    if (!/@[0-9a-f]{40}$/.test(ref)) {
      problems.push(`line ${index + 1}: an action is not pinned to a full commit SHA`);
    }
  });
  return problems;
}

/** The only files `.github/workflows` may hold. A new workflow is added here by its own reviewed change (#455). */
export const WORKFLOW_FILES = ["ci.yml", "deploy-vercel.yml"] as const;

/**
 * The rules below read `ci.yml` and `deploy-vercel.yml`, so any other workflow could take a secret, an environment or write access
 * on a pull request unchecked. `names` is everything in the directory. Returns the broken rules (empty when fine).
 */
export function workflowDirProblems(names: readonly string[]): string[] {
  const allowed: readonly string[] = WORKFLOW_FILES;
  return [
    ...names
      .filter((name) => !allowed.includes(name))
      .map(
        (name) =>
          `.github/workflows/${name}: not an allowed workflow file (only ${allowed.join(" and ")})`,
      ),
    ...allowed
      .filter((name) => !names.includes(name))
      .map((name) => `.github/workflows/${name} is missing`),
  ];
}

/**
 * Every update entry in .github/dependabot.yml must open its PRs against develop (#225). Dependabot defaults to the repository's
 * default branch, main, which would skip develop, the review gates and the Preview. A plain text scan of the entries.
 */
export function dependabotProblems(config: string): string[] {
  const lines = config.split("\n");
  const starts = lines.flatMap((line, index) =>
    /^ {2}- package-ecosystem:/.test(line) ? [index] : [],
  );
  if (starts.length === 0) return ["no update entries found"];
  return starts.flatMap((start, entry) => {
    const end = starts[entry + 1] ?? lines.length;
    const body = lines.slice(start, end);
    const ecosystem = /package-ecosystem:\s*(\S+)/.exec(body[0])?.[1] ?? "?";
    const targets = body.flatMap((line) => /^ {4}target-branch:\s*(\S+)\s*$/.exec(line)?.[1] ?? []);
    if (targets.length === 1 && targets[0] === "develop") return [];
    return [
      `entry ${entry + 1} (${ecosystem}): target-branch must be set exactly once, to develop`,
    ];
  });
}

function jobBody(workflow: string, job: string): string | null {
  const start = workflow.search(new RegExp(`^  ${job}:\\s*$`, "m"));
  if (start < 0) return null;
  const rest = workflow.slice(start + 1);
  const next = rest.search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
  return next < 0 ? rest : rest.slice(0, next);
}

/**
 * The meaningful lines of the step whose name starts with `namePrefix`: indentation, blank lines and comments dropped, in order.
 * Null when there is no such step. Used to pin the few steps that guard the stable Preview alias to exactly what was reviewed.
 */
export function stepLines(workflow: string, namePrefix: string): string[] | null {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line.trim().startsWith(`- name: ${namePrefix}`));
  if (start < 0) return null;
  const indent = lines[start].length - lines[start].trimStart().length;
  const out: string[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    const own = line.length - line.trimStart().length;
    if (index > start && trimmed !== "" && own <= indent) break;
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    out.push(trimmed);
  }
  return out;
}

/** #455 stage 3a: the one install both Preview and Production run (anonymous, public registry, no condition). Exactly as reviewed. */
export const PUBLIC_INSTALL_STEP = [
  "- name: Install without package credential",
  "run: node scripts/public-install.mjs",
];

/** The three steps that decide whether the stable alias moves, exactly as reviewed (#96). Any change is a deliberate edit here. */
export const ALIAS_HEAD_STEP = [
  "- name: Is this run still the develop head? (preview only)",
  "id: alias_head",
  "if: env.TARGET == 'preview'",
  "env:",
  "GH_TOKEN: ${{ github.token }}",
  "run: |",
  'head=$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/develop" --jq .object.sha)',
  'npx tsx scripts/check-alias-head.ts "$GITHUB_SHA" "$head"',
];
export const ALIAS_SET_STEP = [
  "- name: Assign the stable Preview alias",
  "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'",
  "env:",
  "VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}",
  "DEPLOY_URL: ${{ steps.deploy.outputs.url }}",
  'run: npx tsx scripts/assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
];
export const ALIAS_SMOKE_STEP = [
  "- name: Smoke test the alias",
  "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'",
  "env:",
  "VERCEL_AUTOMATION_BYPASS_SECRET: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}",
  "ACCOUNT_CLOSURE_MODE: ${{ steps.deploy_env.outputs.account_closure }}",
  'run: npx tsx scripts/smoke-test.ts "https://${PREVIEW_ALIAS}" --account-closure="$ACCOUNT_CLOSURE_MODE"',
];
/** The Production release stages and stops (never promotes). These three steps are exactly as reviewed. */
export const PROD_RECORD_STEP = [
  "- name: Record the live Production deployment",
  "id: live",
  "if: env.TARGET == 'production'",
  "env:",
  "VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}",
  "run: npx tsx scripts/staged-production.ts record",
];
export const DEPLOY_STEP = [
  "- name: Deploy",
  "id: deploy",
  "env:",
  "VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}",
  "run: |",
  'log="$RUNNER_TEMP/deploy.log"',
  "status=0",
  'if [ "$TARGET" = production ]; then',
  "tree=$(git rev-parse 'HEAD^{tree}')",
  'echo "tree=$tree" >> "$GITHUB_OUTPUT"',
  'url=$(vercel deploy --prebuilt --prod --skip-domain --meta releaseSha="$GITHUB_SHA" --meta releaseTree="$tree" --token="$VERCEL_TOKEN" 2>"$log") || status=$?',
  "else",
  'url=$(vercel deploy --prebuilt --target=preview --meta releaseSha="$GITHUB_SHA" --token="$VERCEL_TOKEN" 2>"$log") || status=$?',
  "fi",
  'cat "$log" >&2',
  'if [ "$status" -ne 0 ]; then exit "$status"; fi',
  'echo "url=$url" >> "$GITHUB_OUTPUT"',
  'echo "Deployment: SUCCEEDED ($TARGET): $url. The checks after it are reported on their own lines." >> "$GITHUB_STEP_SUMMARY"',
];
/** The one step allowed to run after a failure: it only reads, and only once the live deployment was recorded. */
const STAGED_VERIFY_IF =
  "if: always() && env.TARGET == 'production' && steps.live.outputs.id != ''";
export const PROD_VERIFY_STEP = [
  "- name: Verify the staged Production deployment and report",
  STAGED_VERIFY_IF,
  "env:",
  "VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}",
  "LIVE_BEFORE_ID: ${{ steps.live.outputs.id }}",
  "LIVE_BEFORE_SHA: ${{ steps.live.outputs.sha }}",
  "JOB_STATUS: ${{ job.status }}",
  "DEPLOY_URL: ${{ steps.deploy.outputs.url }}",
  "RELEASE_TREE: ${{ steps.deploy.outputs.tree }}",
  "run: npx tsx scripts/staged-production.ts verify",
];
/** The deployment-URL smoke test is for Previews only: a production deployment's generated address is behind Vercel Authentication. */
export const DEPLOY_SMOKE_STEP = [
  "- name: Smoke test",
  "if: env.TARGET == 'preview'",
  "env:",
  "DEPLOY_URL: ${{ steps.deploy.outputs.url }}",
  "VERCEL_AUTOMATION_BYPASS_SECRET: ${{ secrets.VERCEL_AUTOMATION_BYPASS_SECRET }}",
  "ACCOUNT_CLOSURE_MODE: ${{ steps.deploy_env.outputs.account_closure }}",
  'run: npx tsx scripts/smoke-test.ts "$DEPLOY_URL" --account-closure="$ACCOUNT_CLOSURE_MODE"',
];
/** The smoke mode comes only from the pulled-and-validated target environment, never a hard-coded target assumption. */
export const DEPLOY_ENV_STEP = [
  "- name: Check the deploy environment (names only, no values)",
  "id: deploy_env",
  "env:",
  "PRODUCTION_DB_HOST: ${{ secrets.PRODUCTION_DB_HOST }}",
  'run: npx tsx scripts/check-deploy-env.ts "$TARGET" ".vercel/.env.${TARGET}.local"',
];
/** The locked Vercel CLI install (#208): reproducible from its own lockfile, scripts off, then put on the PATH. */
export const CLI_INSTALL_STEP = [
  "- name: Install the locked Vercel CLI",
  "run: npm ci --prefix tools/vercel-cli --ignore-scripts",
];
/** Removes known-vulnerable bundled code from the CLI and denies run-time builder installs, before the CLI is on the PATH. */
export const CLI_HARDEN_STEP = [
  "- name: Harden the locked Vercel CLI",
  "run: node tools/vercel-cli/harden.mjs",
];
export const CLI_PATH_STEP = [
  "- name: Put the locked Vercel CLI on the PATH",
  'run: echo "$GITHUB_WORKSPACE/tools/vercel-cli/node_modules/.bin" >> "$GITHUB_PATH"',
];
export const CLEANUP_STEP = [
  "- name: Delete superseded Preview deployments",
  "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'",
  "env:",
  "VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}",
  "DEPLOY_URL: ${{ steps.deploy.outputs.url }}",
  'run: npx tsx scripts/cleanup-previews.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
];

/** Repo-owned Vercel settings that keep dependency fetching separate from compilation. */
export function checkVercelConfig(text: string): string[] {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return ["vercel.json is not valid JSON"];
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return ["vercel.json must be an object"];
  }
  const object = config as Record<string, unknown>;
  const problems: string[] = [];
  if (object.framework !== "nextjs") problems.push("vercel.json must pin the Next.js framework");
  if (object.installCommand !== "") {
    problems.push(
      "vercel.json must set installCommand to the empty string so vercel build cannot fetch dependencies",
    );
  }
  return problems;
}

const PREVIEW_ONLY_RING =
  "${{ needs.gate.outputs.target == 'preview' && secrets.FRAMEBRIAR_CREDENTIAL_KEYS || '' }}";

/** What must be true of `.github/workflows/deploy-vercel.yml`. Returns the broken rules (empty when fine). */
export function checkDeployWorkflow(workflow: string): string[] {
  const problems: string[] = [];
  const count = (pattern: RegExp) => (workflow.match(pattern) ?? []).length;
  const injection =
    /^( *)- name: Inject deployment secrets[^\n]*\n((?:\1 {2}.*\n|\n)*)/m.exec(workflow)?.[0] ?? "";

  // Triggers: the preview deploy is called by ci.yml (never a trigger of its own); production is a manual run.
  const on = workflow.slice(workflow.search(/^on:/m), workflow.search(/^concurrency:/m));
  if (!/^on:/m.test(workflow) || on.length === 0) problems.push("no `on:` block");
  if (/^\s*push:/m.test(on))
    problems.push("a push must not trigger the deploy workflow directly; ci.yml calls it after CI");
  if (!/^\s*workflow_call:/m.test(on))
    problems.push("the preview deploy must be callable from ci.yml (workflow_call)");
  if (!/^\s*workflow_dispatch:/m.test(on))
    problems.push("production needs the manual workflow_dispatch trigger");
  if (/pull_request/.test(workflow))
    problems.push("a pull request must never trigger a deploy workflow");
  if (/secrets:\s*inherit/.test(workflow)) problems.push("secrets must not be inherited");
  if (/\bsleep\b|seq 1 /.test(workflow))
    problems.push("the deploy must not poll or wait for CI (it is billed idle time)");
  const requireCi = /- name: Require green CI[^\n]*\n((?: {8}.*\n)*)/.exec(workflow)?.[1] ?? "";
  if (!/if:\s*github\.event_name == 'workflow_dispatch'/.test(requireCi))
    problems.push("the CI check must guard the manual (production) run");
  if (!/scripts\/require-ci\.ts/.test(requireCi))
    problems.push("the CI check must run scripts/require-ci.ts");
  if (!/^ *run: npx tsx scripts\/require-ci\.ts "\$GITHUB_SHA"$/m.test(requireCi))
    problems.push("the CI check must pass only the commit, so that only a push run on main counts");

  // #455 stage 3a: this workflow holds no package credential at all. Production installs anonymously through the one reviewed helper
  // (the pinned step below), for Preview and Production alike. Dependency lifecycle scripts run later, and Vercel's own install is disabled.
  const permissionBlock = /^permissions:\n((?: {2}.*\n)*)/m.exec(workflow)?.[1] ?? "";
  if (/^ {2}packages:\s*/m.test(permissionBlock))
    problems.push("the deploy workflow must not grant the repository token package access");
  if (stepsOf(jobBody(workflow, "gate") ?? "", "run: npm ci\n").length !== 0)
    problems.push("the release gate must not install dependencies or receive the package secret");
  if (/FRAMEBRIAR_PACKAGES_TOKEN|REVIEWED_PACKAGE_READ|NODE_AUTH_TOKEN/.test(workflow))
    problems.push("the deploy workflow must not reference any package credential");
  const gateSetup = stepsOf(jobBody(workflow, "gate") ?? "", "uses: actions/setup-node@");
  if (
    gateSetup.length !== 1 ||
    !/^ {10}node-version-file: \.nvmrc$/m.test(gateSetup[0]) ||
    !/^ {10}package-manager-cache: false$/m.test(gateSetup[0])
  )
    problems.push(
      "the release gate runs TypeScript on the Node pinned in .nvmrc, with no npm cache",
    );
  const setup = stepsOf(jobBody(workflow, "deploy") ?? "", "uses: actions/setup-node@");
  if (
    setup.length !== 1 ||
    !/^ {10}package-manager-cache: false$/m.test(setup[0]) ||
    /^ +cache:/m.test(setup[0])
  )
    problems.push("the deploy job must not restore or save an npm cache");
  const deployJob = jobBody(workflow, "deploy") ?? "";
  if (
    stepsOf(deployJob, "npm ci --ignore-scripts\n").length !== 0 ||
    /npm install\b/.test(deployJob)
  )
    problems.push(
      "the deploy job must install dependencies only through scripts/public-install.mjs",
    );
  const at = (needle: string) => deployJob.indexOf(needle);
  if (
    at("scripts/public-install.mjs") < 0 ||
    at("scripts/public-install.mjs") > at("Run install scripts without package credential") ||
    /Preview needs the private/.test(deployJob)
  )
    problems.push(
      "the one anonymous install (Preview and Production) must run before any dependency script, and Preview must not refuse",
    );
  const installScripts = stepsOf(
    jobBody(workflow, "deploy") ?? "",
    "Run install scripts without package credential",
  );
  if (
    installScripts.length !== 1 ||
    !/run:\s*npm rebuild esbuild unrs-resolver && node scripts\/install-hooks\.mjs/.test(
      installScripts[0],
    ) ||
    /NODE_AUTH_TOKEN|FRAMEBRIAR_PACKAGES_TOKEN/.test(installScripts[0])
  ) {
    problems.push(
      "dependency lifecycle scripts must run once, after install, without package credentials",
    );
  }
  const buildStep = stepsOf(jobBody(workflow, "deploy") ?? "", "- name: Build")[0] ?? "";
  if (/NODE_AUTH_TOKEN|FRAMEBRIAR_PACKAGES_TOKEN/.test(buildStep))
    problems.push(
      "vercel build and everything it launches must not receive the package credential",
    );
  if (!/npx tsx scripts\/check-package-credentials\.ts/.test(buildStep))
    problems.push("vercel build must fail closed when a package credential is present");
  // Each deployed target is held to its own artifact check, on the exact Vercel artifact, after the build and before the upload.
  const scans = [
    [
      "Preview contains feedback UI and browser SDK",
      "npm run check:preview-feedback-in-build -- \\.vercel/output \\.next",
      "preview",
      "the exact Vercel Preview artifact must prove feedback UI and SDK are present",
    ],
    [
      "Production contains feedback UI and browser SDK, and no browser credential code",
      "npm run check:production-feedback-in-build -- \\.vercel/output \\.next",
      "production",
      "the exact Vercel Production artifact must prove feedback UI and SDK are present and no browser credential code is",
    ],
    [
      "Production contains no screenshot capture",
      "npm run check:no-capture-in-build -- \\.vercel/output",
      "production",
      "the exact Vercel Production artifact must prove screenshot capture is absent",
    ],
    [
      "Production client bundle holds no secret or server-only code",
      "npm run check:client-bundle",
      "production",
      "the Production client bundle must be scanned for secrets and server-only code",
    ],
  ] as const;
  for (const [name, command, target, message] of scans) {
    const steps = stepsOf(jobBody(workflow, "deploy") ?? "", name);
    if (
      steps.length !== 1 ||
      !new RegExp(`^\\s*if:\\s*env\\.TARGET == '${target}'\\s*$`, "m").test(steps[0]) ||
      !new RegExp(`^\\s*run: ${command}\\s*$`, "m").test(steps[0])
    ) {
      problems.push(message);
    }
  }
  const buildIndex = workflow.indexOf("      - name: Build\n");
  const deployIndex = workflow.indexOf("      - name: Deploy\n");
  for (const [check] of scans) {
    const index = workflow.indexOf(`      - name: ${check}\n`);
    if (!(index > buildIndex && index < deployIndex)) {
      problems.push(`${check} must run after build and before deploy`);
    }
  }
  const cliInstall =
    stepsOf(jobBody(workflow, "deploy") ?? "", "Install the locked Vercel CLI")[0] ?? "";
  if (/NODE_AUTH_TOKEN/.test(cliInstall))
    problems.push("the independently locked Vercel CLI install must not receive the package token");

  // A production build never captures screenshots (#130): the switch is forced off on the build line itself.
  if (!/FEEDBACK_SCREENSHOTS=0 vercel build --prod/.test(workflow))
    problems.push("the production build must set FEEDBACK_SCREENSHOTS=0");
  // It is also the ONLY deploy build that switches feedback on: repo-controlled, on the build line itself, never from a
  // deployment setting (check-deploy-env refuses the flag in the pulled environment).
  if (
    !/VERCEL_ENV=production FEEDBACK_PRODUCTION_BUILD=1 FEEDBACK_SCREENSHOTS=0 vercel build --prod/.test(
      workflow,
    )
  )
    problems.push("the production build must set FEEDBACK_PRODUCTION_BUILD=1 on its build line");
  const uncommented = workflow.replace(/^\s*#.*$/gm, "");
  if ((uncommented.match(/FEEDBACK_PRODUCTION_BUILD/g) ?? []).length !== 1)
    problems.push("only the production build line may set FEEDBACK_PRODUCTION_BUILD");

  // The gate decides the target and holds no secret and no environment.
  const gate = jobBody(workflow, "gate");
  if (!gate) problems.push("the gate job is missing");
  else {
    if (/secrets\./.test(gate)) problems.push("the gate job must not read any secret");
    if (/^\s+environment:/m.test(gate))
      problems.push("the gate job must not use a GitHub environment");
    if (!/node --experimental-strip-types scripts\/release-gate\.ts/.test(gate))
      problems.push("the gate job must run the dependency-free release gate");
    if (/run:[^\n]*\$\{\{\s*(?:github|inputs)\./.test(gate)) {
      problems.push(
        "the gate job must pass context through env, never interpolate it into a shell command",
      );
    }
  }

  // The deploy job runs only after the gate, in the environment the gate chose.
  const deploy = jobBody(workflow, "deploy");
  if (!deploy) problems.push("the deploy job is missing");
  else {
    if (!/^\s+needs:\s*gate\s*$/m.test(deploy)) problems.push("the deploy job must need the gate");
    if (!/^\s+environment:\s*\$\{\{\s*needs\.gate\.outputs\.target\s*\}\}\s*$/m.test(deploy)) {
      problems.push("the deploy job's environment must be the target the gate chose");
    }
    if (!/^\s+TARGET:\s*\$\{\{\s*needs\.gate\.outputs\.target\s*\}\}\s*$/m.test(deploy)) {
      problems.push("TARGET must come from the gate");
    }
    // Seeding: preview only, by the guarded script, never the raw seed command.
    if (/db:seed(?!:preview)/.test(deploy))
      problems.push("only `db:seed:preview` may seed from the pipeline");
    const seed = /^(.*\n){0,8}?.*db:seed:preview/m.exec(deploy)?.[0] ?? "";
    if (!/if:\s*env\.TARGET == 'preview'/.test(seed)) {
      problems.push("the seed step must run only when TARGET is preview");
    }
  }

  // Secrets: the Vercel token only in the six steps that talk to Vercel (pull, deploy, assigning the Preview alias, tidying up old
  // Previews, and the two read-only Production steps); the database secret only in the deploy job.
  if (count(/secrets\.VERCEL_TOKEN/g) !== 6)
    problems.push(
      "VERCEL_TOKEN must be read by exactly six steps (pull, deploy, the Preview alias, the Preview cleanup, the live record and the staged verification)",
    );

  // The stable Preview alias (#96): assigned only after a green deploy and smoke test, only for the develop head, only for a
  // preview, and never by a step that runs after a failure.
  const aliasStep =
    /^( *)- name: Assign the stable Preview alias[^\n]*\n((?:\1 {2}.*\n|\n)*)/m.exec(
      workflow,
    )?.[0] ?? "";
  const headStep =
    /^( *)- name: Is this run still the develop head\?[^\n]*\n((?:\1 {2}.*\n|\n)*)/m.exec(
      workflow,
    )?.[0] ?? "";
  if (count(/scripts\/assign-alias\.ts/g) !== 1)
    problems.push("the Preview alias must be set by exactly one step");
  // Not the CLI: `vercel alias` loads the token's user first, which answers 404 for this token (see src/tooling/alias-api.ts).
  if (/\bvercel alias\b/.test(workflow.replace(/^\s*#.*$/gm, "")))
    problems.push("the alias must be assigned by scripts/assign-alias.ts, never the vercel CLI");
  if (!/assign-alias\.ts "\$DEPLOY_URL" "\$PREVIEW_ALIAS"/.test(aliasStep)) {
    problems.push("the alias step must assign the deployed URL to PREVIEW_ALIAS");
  }
  if (
    !/^\s+if:\s*env\.TARGET == 'preview' && steps\.alias_head\.outputs\.assign == 'true'\s*$/m.test(
      aliasStep,
    )
  ) {
    problems.push(
      "the alias may be set only for a preview run whose commit is still the develop head",
    );
  }
  if (
    !/^\s+if:\s*env\.TARGET == 'preview'\s*$/m.test(headStep) ||
    !/id:\s*alias_head/.test(headStep)
  ) {
    problems.push("the develop head check must run for previews only and be the step alias_head");
  }
  // The guard steps are pinned to exactly what was reviewed: the head is read from heads/develop (not this run's own SHA, not another
  // branch), compared with this run's SHA, and the alias is set to the deployed URL with the one reviewed command and nothing else.
  for (const [prefix, expected, what] of [
    ["Is this run still the develop head?", ALIAS_HEAD_STEP, "develop head check"],
    ["Assign the stable Preview alias", ALIAS_SET_STEP, "alias assignment"],
    ["Smoke test the alias", ALIAS_SMOKE_STEP, "alias smoke test"],
    ["Record the live Production deployment", PROD_RECORD_STEP, "live deployment record"],
    ["Deploy", DEPLOY_STEP, "deploy"],
    ["Verify the staged Production deployment", PROD_VERIFY_STEP, "staged verification"],
    ["Smoke test", DEPLOY_SMOKE_STEP, "deployment smoke test"],
    ["Check the deploy environment", DEPLOY_ENV_STEP, "deployment environment check"],
    ["Install without package credential", PUBLIC_INSTALL_STEP, "anonymous public install"],
    ["Install the locked Vercel CLI", CLI_INSTALL_STEP, "locked Vercel CLI install"],
    ["Harden the locked Vercel CLI", CLI_HARDEN_STEP, "Vercel CLI hardening"],
    ["Put the locked Vercel CLI on the PATH", CLI_PATH_STEP, "Vercel CLI PATH"],
    ["Delete superseded Preview deployments", CLEANUP_STEP, "Preview cleanup"],
  ] as const) {
    const actual = stepLines(workflow, prefix);
    if (
      !actual ||
      actual.length !== expected.length ||
      actual.some((line, i) => line !== expected[i])
    ) {
      problems.push(
        `the ${what} step must be exactly as reviewed (see ALIAS_*_STEP in workflow-check.ts)`,
      );
    }
  }
  const code = workflow
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  if (
    /\b(always|failure|cancelled)\(\)|continue-on-error/.test(code.replace(STAGED_VERIFY_IF, ""))
  ) {
    problems.push(
      "no step may run after a failure or continue past one (the alias must not move then)",
    );
  }
  const headAt = workflow.indexOf("scripts/check-alias-head.ts");
  const aliasAt = workflow.indexOf("scripts/assign-alias.ts");
  // The deployment-URL smoke test (Preview), not the Production alias one, comes before the Preview alias section.
  const firstSmokeAt = workflow.indexOf('scripts/smoke-test.ts "$DEPLOY_URL"');
  const lastSmokeAt = workflow.lastIndexOf("scripts/smoke-test.ts");
  if (!(firstSmokeAt >= 0 && firstSmokeAt < headAt && headAt < aliasAt && aliasAt < lastSmokeAt)) {
    problems.push(
      "the order must be: smoke test, develop head check, alias set, smoke test of the alias",
    );
  }
  // The cleanup (#135) comes last: after the alias moved and was smoke-tested, one step, only for the script that confirms the target.
  const cleanupAt = workflow.indexOf("scripts/cleanup-previews.ts");
  if (count(/scripts\/cleanup-previews\.ts/g) !== 1 || cleanupAt < lastSmokeAt) {
    problems.push("the Preview cleanup must be one step, after the alias smoke test");
  }
  if (/\bvercel (remove|rm)\b/.test(code)) {
    problems.push(
      "old deployments are removed only by scripts/cleanup-previews.ts, never the vercel CLI",
    );
  }
  if (!/smoke-test\.ts "https:\/\/\$\{PREVIEW_ALIAS\}"/.test(workflow)) {
    problems.push("the alias itself must be smoke-tested");
  }
  if (!/^ {2}PREVIEW_ALIAS: travel-packing-preview\.vercel\.app\b/m.test(workflow)) {
    problems.push("PREVIEW_ALIAS must be travel-packing-preview.vercel.app");
  }
  // Production stages only. Nothing here may move the public address: no promote, rollback or alias call, by CLI or REST.
  if (!/^ {2}PRODUCTION_ALIAS: packed-smart\.vercel\.app\b/m.test(workflow)) {
    problems.push("PRODUCTION_ALIAS must be packed-smart.vercel.app");
  }
  if (/\bvercel (promote|rollback|alias)\b|\/promote\b|\/rollback\b|api\.vercel\.com/.test(code)) {
    problems.push("this workflow never promotes, rolls back or calls the Vercel API inline");
  }
  if (!/vercel deploy --prebuilt --prod --skip-domain /.test(code)) {
    problems.push("a production deploy must be staged with --skip-domain");
  }
  if (count(/--meta releaseSha="\$GITHUB_SHA"/g) !== 2) {
    problems.push(
      'both deploys must label the deployment with the release commit (--meta releaseSha="$GITHUB_SHA")',
    );
  }
  const recordAt = workflow.indexOf("scripts/staged-production.ts record");
  const stagedAt = workflow.indexOf("scripts/staged-production.ts verify");
  if (
    count(/scripts\/staged-production\.ts/g) !== 2 ||
    !(
      recordAt >= 0 &&
      recordAt < workflow.indexOf("db:migrate:remote") &&
      recordAt < workflow.indexOf("vercel deploy --prebuilt") &&
      workflow.indexOf("scripts/check-deploy-target.ts") < stagedAt
    )
  ) {
    problems.push(
      "the order must be: live record, migration, staged deploy, deploy target check, staged verification",
    );
  }
  // Never smoke-test a production deployment's generated address (Vercel Authentication answers there, not the app).
  if (
    /scripts\/smoke-test\.ts "\$DEPLOY_URL"/.test(workflow) &&
    !/if:\s*env\.TARGET == 'preview'\s*\n\s*env:\s*\n\s*DEPLOY_URL/.test(workflow)
  ) {
    problems.push("the deployment-URL smoke test must run for previews only");
  }
  const firstSecretLine = workflow.split("\n").findIndex((line) => /secrets\./.test(line));
  const deployLine = workflow.split("\n").findIndex((line) => /^ {2}deploy:\s*$/.test(line));
  if (firstSecretLine >= 0 && deployLine >= 0 && firstSecretLine < deployLine) {
    problems.push("secrets may only be read in the deploy job");
  }
  // The injection step names DATABASE_URL as one of the four it writes; that is the only place the pooled name may appear.
  if (/\bDATABASE_URL\s*:/.test(workflow.replace(injection, "")))
    problems.push("migrations must use DATABASE_URL_UNPOOLED, never the pooled URL");
  if (!/secrets\.DATABASE_URL_UNPOOLED/.test(workflow))
    problems.push("the direct database URL secret is not used");

  // Secret injection (vercel pull cannot read Vercel Secrets): after the pull, before the check and build, for either
  // target through its selected GitHub environment, and the values come from secrets.* alone.
  const stepStart = (needle: string) => workflow.indexOf(needle);
  const pull = stepStart("vercel pull --yes");
  const inject = stepStart("scripts/inject-deploy-secrets.ts");
  const checkEnv = stepStart("scripts/check-deploy-env.ts");
  const build = stepStart("vercel build");
  if (inject < 0) problems.push("the deployment secret injection step is missing");
  else {
    if (!(pull >= 0 && pull < inject && inject < checkEnv && checkEnv < build)) {
      problems.push(
        "the secret injection must run after vercel pull and before the env check and the build",
      );
    }
    if (/^\s+if:/m.test(injection)) {
      problems.push("the secret injection must run for both Preview and Production");
    }
    // The step does one thing: run the script on the pulled file. Nothing else may sit beside it that could echo a value.
    const runLines = [...injection.matchAll(/^\s+run:\s*(.*)$/gm)].map((match) => match[1].trim());
    if (
      runLines.length !== 1 ||
      runLines[0] !== 'npx tsx scripts/inject-deploy-secrets.ts ".vercel/.env.${TARGET}.local"'
    ) {
      problems.push(
        "the secret injection step must run exactly the injection script on the pulled target file",
      );
    }
    for (const name of [
      "DATABASE_URL",
      "DATABASE_URL_UNPOOLED",
      "OWNER_EMAIL_ALLOWLIST",
      "NEON_AUTH_COOKIE_SECRET",
    ]) {
      if (
        !new RegExp(`^\\s+${name}:\\s*\\$\\{\\{\\s*secrets\\.${name}\\s*\\}\\}\\s*$`, "m").test(
          injection,
        )
      ) {
        problems.push(`${name} must be injected from secrets.${name}`);
      }
    }
    // Production's key ring is runtime-only (it lives in Vercel Production): only a preview run may be handed one.
    const ringLine = `FRAMEBRIAR_CREDENTIAL_KEYS: ${PREVIEW_ONLY_RING}`;
    if (!injection.split("\n").some((line) => line.trim() === ringLine)) {
      problems.push(
        "FRAMEBRIAR_CREDENTIAL_KEYS must be passed to the injection step for preview only",
      );
    }
    const values = [...injection.matchAll(/^\s+([A-Z_]+):\s*(.+)$/gm)];
    if (
      values.some(
        ([, name, value]) =>
          !(name === "FRAMEBRIAR_CREDENTIAL_KEYS" && value.trim() === PREVIEW_ONLY_RING) &&
          !/^\$\{\{\s*secrets\.[A-Z_]+\s*\}\}$/.test(value.trim()),
      )
    ) {
      problems.push("the secret injection may take values from secrets.* only");
    }
  }
  // Those four secret names are read in that one step and nowhere else (the migration URL is the one reuse).
  for (const name of [
    "DATABASE_URL",
    "OWNER_EMAIL_ALLOWLIST",
    "NEON_AUTH_COOKIE_SECRET",
    "FRAMEBRIAR_CREDENTIAL_KEYS",
  ]) {
    if (count(new RegExp(`secrets\\.${name}\\b`, "g")) > 1) {
      problems.push(`secrets.${name} must be read only by the secret injection step`);
    }
  }

  // The project's build settings are printed after the pull (they decide the builder), before the build.
  const settingsAt = workflow.indexOf("scripts/print-project-settings.ts");
  if (!(pull >= 0 && pull < settingsAt && settingsAt < workflow.indexOf("vercel build"))) {
    problems.push("the project settings must be printed after vercel pull and before the build");
  }

  // The build output is checked for server functions after the build and before anything is uploaded.
  const buildAt = workflow.indexOf("vercel build");
  const outputCheckAt = workflow.indexOf("scripts/check-build-output.ts");
  const uploadAt = workflow.indexOf("vercel deploy --prebuilt");
  if (!(buildAt >= 0 && buildAt < outputCheckAt && outputCheckAt < uploadAt)) {
    problems.push("the build output check must run after the build and before the deploy");
  }

  // The deploy names its target outright (Vercel assigns a project's FIRST deployment to production when none is given), and
  // a check of the CLI's own output runs after it and before the smoke test.
  if (!/vercel deploy --prebuilt --target=preview\b/.test(workflow)) {
    problems.push("a preview deploy must pass --target=preview");
  }
  if (!/vercel deploy --prebuilt --prod\b/.test(workflow)) {
    problems.push("a production deploy must pass --prod");
  }
  if (/vercel deploy --prebuilt --token/.test(workflow)) {
    problems.push("no deploy may leave its target to Vercel's default");
  }
  const deployAt = workflow.indexOf("vercel deploy --prebuilt");
  const targetCheckAt = workflow.indexOf("scripts/check-deploy-target.ts");
  const smokeAt = workflow.indexOf("scripts/smoke-test.ts");
  if (!(deployAt >= 0 && deployAt < targetCheckAt && targetCheckAt < smokeAt)) {
    problems.push("the deploy target check must run after the deploy and before the smoke test");
  }

  // Safety steps and pins.
  for (const step of [
    "check-deploy-env",
    "check-migration-target",
    "check:no-e2e-in-build",
    "db:migrate:remote",
    "smoke-test",
  ]) {
    if (!workflow.includes(step)) problems.push(`the ${step} step is missing`);
  }
  const migrationTarget = workflow.indexOf("check-migration-target");
  if (
    workflow.indexOf("db:migrate:remote") < migrationTarget ||
    workflow.indexOf("db:seed:preview") < migrationTarget
  ) {
    problems.push("the migration target must be checked before migrating or seeding");
  }
  if (!/VERCEL_CLI_VERSION:\s*\d+\.\d+\.\d+\b/.test(workflow))
    problems.push("the Vercel CLI version must be pinned");
  if (/@latest\b/.test(workflow)) problems.push("nothing may be installed at @latest");
  // The Vercel CLI is installed only from its own lockfile (#208). It holds a production-capable token in later steps, so its
  // dependency graph must not be resolved at run time: no global or ad-hoc install of it, no npx that could download it.
  const cliCode = workflow
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  if (
    /\bnpm\s+(install|i|add)\b[^\n]*\bvercel\b|\bnpm\s+(install|i)\b[^\n]*(--global|\s-g\b)/.test(
      cliCode,
    )
  )
    problems.push(
      "the Vercel CLI must not be installed with npm install or globally; it comes from tools/vercel-cli/package-lock.json",
    );
  if (/\bnpx\b(?![^\n]*\btsx\b)[^\n]*\bvercel\b/.test(cliCode))
    problems.push(
      "the Vercel CLI must not be run with npx (it could resolve a new dependency graph)",
    );
  const cliInstallAt = workflow.indexOf("npm ci --prefix tools/vercel-cli");
  const cliHardenAt = workflow.indexOf("node tools/vercel-cli/harden.mjs");
  const cliPathAt = workflow.indexOf("tools/vercel-cli/node_modules/.bin");
  const firstCliUseAt = workflow.indexOf("vercel pull --yes");
  if (!(
    cliInstallAt >= 0 &&
    cliInstallAt < cliHardenAt &&
    cliHardenAt < cliPathAt &&
    cliPathAt < firstCliUseAt
  )) {
    problems.push(
      "the order must be: install the locked Vercel CLI, harden it, put it on the PATH, then the first vercel command",
    );
  }
  // The e2e build exists only inside a CI run; a deploy builds its own, exactly as production does.
  if (/download-artifact|upload-artifact|e2e-build|NEXT_PUBLIC_E2E_BUILD\s*[:=]/.test(workflow))
    problems.push("the deploy must never use an artifact or an e2e build");
  if (!/secrets\.PRODUCTION_DB_HOST/.test(workflow)) {
    problems.push("PRODUCTION_DB_HOST must be passed to the host checks, from the secret store");
  }
  // GitHub prints step env values in the log and masks only secrets, so these two must never come from variables.
  for (const name of ["PRODUCTION_DB_HOST", "PREVIEW_SEED_OWNER_ID"]) {
    if (new RegExp(`vars\\.${name}\\b`).test(workflow)) {
      problems.push(`${name} must be a secret, not a variable (variables are printed in the log)`);
    }
  }
  if (!/secrets\.PREVIEW_SEED_OWNER_ID/.test(workflow)) {
    problems.push("the seed step must read PREVIEW_SEED_OWNER_ID as a secret");
  }
  return problems;
}

/** The ci job needs room for a slow runner: a healthy full run is ~19 minutes, and a cancelled run stops the deploy that follows it. */
export const MIN_CI_TIMEOUT_MINUTES = 35;

/** The jobs `ci.yml` may have. A new job must be added here, to the `ci` job's needs and to its summary script together. */
export const CI_JOBS = [
  "mode",
  "bridge",
  "scan",
  "checks",
  "unit",
  "build",
  "e2e-build",
  "e2e",
  "ci",
  "deploy",
] as const;
/** The jobs that wait for the mode and run only in full mode. */
const HEAVY_JOBS = ["unit", "build", "e2e-build", "e2e"] as const;
/** The jobs the `ci` summary waits for (everything but itself and the deploy). */
const SUMMARY_NEEDS = ["mode", "bridge", "scan", "checks", ...HEAVY_JOBS] as const;

/** The job names a `needs:` line or list names, from the job's own text. */
function jobNeeds(job: string): string[] {
  const inline = /^ {4}needs:\s*\[([^\]]*)\]\s*$/m.exec(job)?.[1];
  if (inline !== undefined)
    return inline
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
  const single = /^ {4}needs:\s*([A-Za-z0-9_-]+)\s*$/m.exec(job)?.[1];
  if (single) return [single];
  const block = /^ {4}needs:\s*\n((?: {6}- .*\n)+)/m.exec(job)?.[1];
  return block ? [...block.matchAll(/- ([A-Za-z0-9_-]+)/g)].map((m) => m[1]) : [];
}

/** The `run:` script of the step whose name contains `needle`, as the shell would read it (used by tests to run it). */
export function stepScript(job: string, needle: string): string {
  const step = stepsOf(job, needle)[0] ?? "";
  const block = /^ {8}run:\s*\|\n((?: {10}.*\n?|\n)*)/m.exec(step)?.[1] ?? "";
  return block
    .split("\n")
    .map((line) => line.slice(10))
    .join("\n");
}

/** A job's text without its YAML comment lines, so a rule never fires on what a comment says. Null when there is no such job. */
export function ciJob(workflow: string, name: string): string | null {
  const job = jobBody(workflow, name);
  return job === null ? null : job.replace(/^\s*#.*\n?/gm, "");
}

/** The only triggers `ci.yml` may have: no path or branch filter that would skip a develop PR, and no privileged event. */
export const CI_TRIGGERS = [
  "on:",
  "  pull_request:",
  "    branches:",
  "      - develop",
  "      - main",
  "    types: [opened, synchronize, reopened, ready_for_review]",
  "  push:",
  "    branches:",
  "      - develop",
  "      - main",
].join("\n");

/** #455: the events the install jobs run for. A pull request into main is excluded (it has the tree bridge). */
const INSTALL_EVENTS =
  "(github.event_name == 'pull_request' && github.base_ref == 'develop') || (github.event_name == 'push' && (github.ref == 'refs/heads/develop' || github.ref == 'refs/heads/main') && github.ref_protected)";

/** Any mention of the secrets context but `secrets.GITHUB_TOKEN`: dot, bracket, `toJSON(secrets)` and `secrets:` forms alike. */
const OTHER_SECRET = /\bsecrets\b(?!\.GITHUB_TOKEN\b)/i;

/** A plain step or artifact name with no expression in it is prose ("scan for secrets"), not a use of the context. */
const withoutPlainNames = (text: string) =>
  text.replace(/^[ \t]*(?:- )?name:(?!.*\$\{\{).*$/gm, "");

/**
 * The only actions a pull request job may use. Names only: `unpinnedActions` holds each to a full SHA. A new action (a deploy
 * action above all) is a deliberate edit here.
 */
export const PR_ACTIONS = [
  "actions/checkout",
  "actions/setup-node",
  "actions/upload-artifact",
  "actions/download-artifact",
  "actions/cache",
  "gitleaks/gitleaks-action",
] as const;

/**
 * The only lines of a pull request job that may mention Vercel: the locked CLI's install, version and offline tests, and the scan of
 * offline Preview output (`npm run build:preview-output` names no Vercel). Every other form (bare, by path, `npx`) is refused.
 */
const PR_VERCEL_LINES: readonly string[] = [
  "npm ci --prefix tools/vercel-cli --ignore-scripts",
  "node tools/vercel-cli/harden.mjs",
  "tools/vercel-cli/node_modules/.bin/vercel --version",
  "node --test tools/vercel-cli/compatibility.test.mjs",
  "npm run check:preview-feedback-in-build -- .vercel/output .next",
];

/** A step's or job's title, at the indentations YAML titles have here; a line of a `run:` block is indented further. */
const TITLE_LINE = /^(?: {4}| {6}- | {8})name:(?!.*\$\{\{).*$/gm;

/**
 * #455. Everything in `ci.yml` a pull request can reach, which is all of it but the push-only deploy job, must hold nothing to
 * steal and be able to change nothing: no secret, environment, write permission, privileged trigger, deploy or called workflow.
 * This detects drift in reviewed YAML. It cannot stop a pull request from editing the workflow and this check together.
 */
function prReachableProblems(workflow: string): string[] {
  const problems: string[] = [];
  const text = workflow.replace(/^\s*#.*\n?/gm, "");
  const reachable = text.replace(/^ {2}deploy:[ \t]*\n(?:(?: {4}.*|[ \t]*)(?:\n|$))*/m, "");

  const triggers = /^on:\n(?:(?: .*)?\n)*/m.exec(text)?.[0].replace(/\n\s*$/gm, "");
  if (triggers?.trimEnd() !== CI_TRIGGERS)
    problems.push("ci's triggers must be exactly pull_request and push on develop and main");
  if (/\b(?:pull_request_target|workflow_run)\b/.test(text))
    problems.push("ci must not use privileged pull_request_target or workflow_run triggers");
  if (OTHER_SECRET.test(withoutPlainNames(reachable)))
    problems.push("no pull request job may reach a secret other than GITHUB_TOKEN");
  if (/(?:^|[\s{,])["']?environment["']?[ \t]*:/m.test(text))
    problems.push("ci must not use any environment");
  if (!/^permissions:\n {2}contents: read\n(?! )/m.test(text))
    problems.push("ci's workflow permissions must be exactly contents: read");
  if (/:[ \t]*["']?write\b|\bwrite-all\b/.test(text))
    problems.push("ci must not grant any write permission");
  if (
    /^ {4}["']?uses["']?[ \t]*:/m.test(reachable) ||
    /uses["']?[ \t]*:[ \t]*["']?\.\//.test(reachable)
  )
    problems.push("only the deploy job may call a reusable workflow or a local action");
  const used = reachable.matchAll(/(?:^|[\s{,])["']?uses["']?[ \t]*:[ \t]*["']?([^\s"',}]*)/gm);
  if (
    [...used].some((match) => !(PR_ACTIONS as readonly string[]).includes(match[1].split("@")[0]))
  )
    problems.push(`a pull request job may use only these actions: ${PR_ACTIONS.join(", ")}`);
  const vercel = reachable
    .replace(TITLE_LINE, "")
    .split("\n")
    .filter((line) => /vercel/i.test(line))
    .map((line) => line.trim().replace(/^(?:- )?run: /, ""));
  if (vercel.some((line) => !PR_VERCEL_LINES.includes(line)))
    problems.push("no pull request job may deploy or talk to Vercel");
  const jobsBlock = text
    .slice(text.search(/^jobs:/m))
    .split("\n")
    .slice(1);
  if (
    jobsBlock.some((line) => /^(?: {0,2})\S/.test(line) && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(line))
  )
    problems.push("every job must be declared as a plain block, with nothing after the jobs");
  for (const step of reachable.split(/^(?= {6}- )/m))
    if (/uses:\s*actions\/checkout@/.test(step) && !/^ {10}persist-credentials: false$/m.test(step))
      problems.push("every checkout must set persist-credentials: false");
  return problems;
}

/**
 * What must be true of `.github/workflows/ci.yml` (#91, #98). Returns the broken rules (empty when fine).
 * The shape: parallel jobs (checks, unit, the production builds, one e2e build shared by phone and desktop e2e on separate
 * runners), one required summary job named `ci` that needs them all, a mode job every heavy job waits for, gitleaks in the
 * public scan, the real jobs on pull requests into develop with no secret or environment (#455), and a native-`needs` deploy on
 * develop pushes only.
 */
export function checkCiWorkflow(workflow: string): string[] {
  const problems: string[] = prReachableProblems(workflow);
  const jobsStart = workflow.search(/^jobs:/m);
  const jobs = [...workflow.matchAll(/^ {2}([A-Za-z0-9_-]+):\s*$/gm)]
    .filter((match) => (match.index ?? 0) > jobsStart)
    .map((match) => match[1]);
  const body = (name: string) => ciJob(workflow, name);

  // Reviewed commands form a closed vocabulary: do not try to recognize every shell spelling of a deploy or a masked
  // failure. The dependency-free scan and checks both enforce this even when unit is omitted. Comments and blank lines
  // are ignored; changing executable commands requires updating this reviewed fixture along with the workflow.
  for (const [name, expected] of Object.entries(ciRunContract)) {
    const job = body(name) ?? "";
    const actual = [...job.matchAll(/^        run: (.*)\n/gm)].map((match) => {
      if (match[1] !== "|") return [match[1].trimEnd()];
      const block =
        /^(?:(?:          .*|)\n)*/.exec(job.slice(match.index! + match[0].length))?.[0] ?? "";
      return block
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => line.slice(10).trimEnd());
    });
    const runKeys = [...job.matchAll(/^[ \t]*(?:- )?["']?run["']?\s*:/gm)].length;
    if (runKeys !== actual.length || JSON.stringify(actual) !== JSON.stringify(expected))
      problems.push(`the ${name} run commands must be exactly as reviewed in ci-run-contract.json`);
  }

  for (const name of CI_JOBS) if (!body(name)) problems.push(`the ${name} job is missing`);
  for (const name of jobs)
    if (!(CI_JOBS as readonly string[]).includes(name))
      problems.push(
        `unknown job ${name}: add it to CI_JOBS, the ci job's needs and its summary script together`,
      );
  if (!/^\s*pull_request:/m.test(workflow) || !/^\s*push:/m.test(workflow))
    problems.push("ci must run on pull requests and on pushes");
  if (!/ready_for_review/.test(workflow))
    problems.push("marking a draft ready must run CI (ready_for_review)");
  if (/^\s*workflow_dispatch:/m.test(workflow.slice(0, jobsStart)))
    problems.push("ci.yml must not be dispatchable by hand");
  if (/^\s*permissions:\s*(read-all|write-all)/m.test(workflow))
    problems.push("ci must not grant blanket repository token permissions");

  const permissionBlock =
    /^permissions:\n((?: {2}.*\n)*)/m.exec(workflow.slice(0, jobsStart))?.[1] ?? "";
  if (/^ {2}packages:\s*/m.test(permissionBlock))
    problems.push("ci must not grant the repository token package access");
  // #455. The install jobs run for develop pull requests and develop/main pushes, with an anonymous install and no environment.
  const rootInstall = ["- name: Install", "run: npm ci --ignore-scripts"];
  for (const name of ["mode", "checks", ...HEAVY_JOBS]) {
    const job = body(name) ?? "";
    const heavy = name !== "mode" && name !== "checks";
    const condition = heavy
      ? `(${INSTALL_EVENTS}) && needs.mode.outputs.mode == 'full'`
      : INSTALL_EVENTS;
    if (/^ {4}if: (.*)$/m.exec(job)?.[1] !== condition)
      problems.push(
        `${name} job must run only ${heavy ? "in full mode " : ""}on develop pull requests and develop/main pushes`,
      );
    if (
      stepsOf(job, "run: npm ci --ignore-scripts\n").length !== 1 ||
      JSON.stringify(stepLines(job, "Install")) !== JSON.stringify(rootInstall)
    )
      problems.push(
        `${name}'s root install must be exactly the reviewed anonymous npm ci step (no package token)`,
      );
    const setup = stepsOf(job, "uses: actions/setup-node@");
    if (
      setup.length !== 1 ||
      !/^ {10}package-manager-cache: false$/m.test(setup[0]) ||
      /^ +cache:/m.test(setup[0])
    )
      problems.push(`${name} must disable the npm cache for private packages`);
    const scripts = stepsOf(job, "Run install scripts without package credential");
    if (
      scripts.length !== 1 ||
      !/run:\s*npm rebuild esbuild unrs-resolver && node scripts\/install-hooks\.mjs/.test(
        scripts[0],
      ) ||
      /NODE_AUTH_TOKEN|FRAMEBRIAR_PACKAGES_TOKEN|REVIEWED_PACKAGE_READ/.test(scripts[0])
    ) {
      problems.push(
        `${name}'s dependency lifecycle scripts must run once without package credentials`,
      );
    }
  }
  if (/REVIEWED_PACKAGE_READ|NODE_AUTH_TOKEN/.test(workflow))
    problems.push("ci must not reference any package credential or NODE_AUTH_TOKEN");
  if (/FRAMEBRIAR_PACKAGES_TOKEN/.test(workflow))
    problems.push("the retired repository package secret must not be referenced by ci");
  for (const name of jobs)
    if (/^ {6}packages:\s*/m.test(body(name) ?? ""))
      problems.push(`${name}'s explicit permissions must not grant package access`);

  const concurrency = /^concurrency:\n((?: {2}.*\n)*)/m.exec(workflow)?.[1] ?? "";
  if (
    !/cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/.test(concurrency)
  )
    problems.push(
      "only pull request runs may be cancelled by a newer push (a develop push may be deploying)",
    );

  for (const name of jobs.filter((job) => job !== "deploy")) {
    const job = body(name) ?? "";
    if (!/^ {4}timeout-minutes:\s*\d+/m.test(job))
      problems.push(`the ${name} job needs a timeout-minutes`);
    if (OTHER_SECRET.test(withoutPlainNames(job).replace(/secrets:\s*inherit/g, "")))
      problems.push(`the ${name} job must read no secret but GITHUB_TOKEN`);
    if (/secrets:\s*inherit/.test(job)) problems.push(`the ${name} job must not inherit secrets`);
    if (/continue-on-error/.test(job))
      problems.push(`the ${name} job must not use continue-on-error`);
  }
  for (const name of ["unit", "build", "e2e-build", "e2e"] as const) {
    const timeout = Number(/^ {4}timeout-minutes:\s*(\d+)/m.exec(body(name) ?? "")?.[1] ?? NaN);
    if (!(timeout >= MIN_CI_TIMEOUT_MINUTES / 2))
      problems.push(`the ${name} job's timeout-minutes must leave room for a slow runner`);
  }

  // #455 bridge: the only job a main PR needs. Credential-free, read-only, no install, cache, environment or artifact. The helper
  // it runs is checked out from protected develop (never the pull request's tree). Editing this workflow in a PR still needs review.
  const bridge = body("bridge") ?? "";
  if (
    /^ {4}if: (.*)$/m.exec(bridge)?.[1] !==
    "github.event_name == 'pull_request' && github.base_ref == 'main' && github.event.pull_request.head.repo.full_name == github.repository"
  )
    problems.push("the bridge job must run only for same-repository pull requests into main");
  if (
    !/^ {4}permissions:\n {6}contents: read\n {6}actions: read(?: #.*)?\n {6}pull-requests: read\n/m.test(
      bridge,
    )
  )
    problems.push(
      "the bridge job's permissions must be exactly read-only contents, actions and pull-requests",
    );
  if (
    /environment:|actions\/(?:cache|upload-artifact|download-artifact)|npm |npx |secrets\.|NODE_AUTH_TOKEN|REVIEWED_PACKAGE_READ|persist-credentials:\s*true/.test(
      bridge,
    ) ||
    !/persist-credentials:\s*false/.test(bridge) ||
    !/^ {10}ref: refs\/heads\/develop$/m.test(bridge)
  )
    problems.push(
      "the bridge job must check out develop and have no environment, cache, install, artifact or secret",
    );
  if (
    !/^ {10}GH_TOKEN: \$\{\{ github\.token \}\}$/m.test(bridge) ||
    !/run: node scripts\/ci-tree-bridge\.mjs$/m.test(bridge)
  )
    problems.push(
      "the bridge job must run scripts/ci-tree-bridge.mjs with only the read-only github.token",
    );
  if (jobNeeds(bridge).length > 0) problems.push("the bridge job must need nothing");

  // The mode job decides once for everyone.
  const mode = body("mode") ?? "";
  if (!/scripts\/ci-mode\.ts/.test(mode)) problems.push("the mode step is missing");
  if (!/^\s+mode:\s*\$\{\{\s*steps\.mode\.outputs\.mode\s*\}\}\s*$/m.test(mode))
    problems.push("the mode job must output the mode");

  // No package access or private dependency cache in jobs that can run on PRs.
  const scan = body("scan") ?? "";
  if (jobNeeds(scan).length > 0 || /^ {4}if:/m.test(scan))
    problems.push("the scan job must run in every mode and need nothing");
  for (const name of ["scan", "ci"]) {
    if (
      /FRAMEBRIAR_PACKAGES_TOKEN|REVIEWED_PACKAGE_READ|NODE_AUTH_TOKEN|actions\/cache|npm ci|environment:/i.test(
        body(name) ?? "",
      )
    )
      problems.push(`${name} must run without private installs, cache or environment access`);
  }
  const scanNode = (stepLines(scan, "Node for dependency-free CI contract") ?? []).map((line) =>
    line.replace(/\s+#.*$/, ""),
  );
  if (
    scanNode.length !== 5 ||
    scanNode[0] !== "- name: Node for dependency-free CI contract" ||
    !/^uses: actions\/setup-node@[0-9a-f]{40}$/.test(scanNode[1]) ||
    scanNode.slice(2).join("\n") !==
      "with:\nnode-version-file: .nvmrc\npackage-manager-cache: false"
  )
    problems.push("scan must set up the supported Node version without package cache or installs");
  if (/actions\/setup-node/.test(body("ci") ?? ""))
    problems.push("ci must run without private installs, cache or environment access");
  if (!/gitleaks\/gitleaks-action@[0-9a-f]{40}/.test(scan))
    problems.push("secret scanning (gitleaks) must run inside the scan job");
  if (!/fetch-depth:\s*0/.test(scan))
    problems.push("gitleaks needs the full history (fetch-depth: 0)");
  if (!scan.includes('"$RUNNER_TEMP/actionlint"'))
    problems.push("the actionlint check is missing from the scan job");
  const checks = body("checks") ?? "";
  if (jobNeeds(checks).join() !== "scan")
    problems.push("the checks job must wait for the scan job only");
  for (const [needle, label] of [
    ["npm run check:repo-hygiene", "repository hygiene"],
    ["npm run check:workflows", "workflow contract"],
    ["npm run check:audit", "dependency audit gate"],
    ["npm ci --prefix tools/vercel-cli --ignore-scripts", "locked Vercel CLI install"],
    ["node tools/vercel-cli/harden.mjs", "locked Vercel CLI hardening"],
    ["tools/vercel-cli/node_modules/.bin/vercel --version", "locked Vercel CLI version"],
    ["npm run lint", "lint"],
    ["npm run typecheck", "typecheck"],
  ] as const) {
    if (!checks.includes(needle))
      problems.push(`the ${label} check is missing from the checks job`);
  }

  // Every heavy job waits for the mode and runs only in full mode.
  for (const name of HEAVY_JOBS) {
    const job = body(name) ?? "";
    if (!jobNeeds(job).includes("mode")) problems.push(`the ${name} job must need the mode job`);
    const expectedNeeds = name === "e2e" ? ["mode", "e2e-build"] : ["mode"];
    if (jobNeeds(job).join() !== expectedNeeds.join())
      problems.push(`the ${name} job must need exactly ${expectedNeeds.join(", ")}`);
    for (const step of job.split(/^(?= {6}- )/m))
      if (
        /uses: actions\/checkout@/.test(step) &&
        /^\s+["']?(?:ref|repository)["']?\s*:/m.test(step)
      )
        problems.push(
          `the ${name} checkout must use this run's source without a ref or repository override`,
        );
  }
  const requireStep = (name: string, needle: string, message: string) => {
    if (!(body(name) ?? "").includes(needle)) problems.push(message);
  };
  requireStep("unit", "npm run test:coverage", "the unit job must run the coverage tests");
  requireStep("build", "npm run build:webpack", "the build job must run the webpack build");
  // What the deploy scans is made and scanned here too, so a pull request cannot merge what the Preview deploy would refuse.
  const buildJob = body("build") ?? "";
  const offline = buildJob.indexOf("npm run build:preview-output");
  const previewScan = buildJob.indexOf(
    "npm run check:preview-feedback-in-build -- .vercel/output .next",
  );
  if (
    !buildJob.includes("npm ci --prefix tools/vercel-cli --ignore-scripts") ||
    offline < 0 ||
    previewScan < offline ||
    offline < buildJob.indexOf("npm run build:webpack")
  ) {
    problems.push(
      "the build job must make the Preview output offline with the locked Vercel CLI (after the production builds) and run check:preview-feedback-in-build on .vercel/output and .next",
    );
  }
  // The Preview build gets the e2e stubs too, and only a check on that build proves it (the production-build check does not).
  if (!buildJob.includes("npm run check:no-e2e-in-build", offline < 0 ? 0 : offline)) {
    problems.push(
      "the build job must run check:no-e2e-in-build on the Preview output, after build:preview-output",
    );
  }
  // Every Production build in this job is held to ITS OWN four checks, found between that build's step and the next build's step: one
  // build's checks (or another bundler's) can never stand in for another's. The unflagged builds must stay feedback-free; the flagged
  // ones (the deploy will set FEEDBACK_PRODUCTION_BUILD=1) must carry the feature and nothing forbidden. The Preview output goes last
  // (it replaces `.next`) and has its own checks above.
  const unflagged = [
    "check:no-e2e-in-build",
    "check:no-capture-in-build",
    "check:no-feedback-in-build",
    "check:client-bundle",
  ];
  const flagged = [
    "check:production-feedback-in-build",
    "check:no-capture-in-build",
    "check:no-e2e-in-build",
    "check:client-bundle",
  ];
  const BUILD_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
    ["build:production", unflagged],
    ["build:webpack", unflagged],
    ["build:production-feedback", flagged],
    ["build:production-feedback:webpack", flagged],
  ];
  const builds = [...buildJob.matchAll(/^[ \t]*run: npm run (build[\w:-]*)[ \t]*$/gm)].map(
    (match, index, all) => ({
      name: match[1],
      text: buildJob.slice(match.index, all[index + 1]?.index),
    }),
  );
  const expectedOrder = [...BUILD_SECTIONS.map(([name]) => name), "build:preview-output"];
  if (builds.map((build) => build.name).join(" ") !== expectedOrder.join(" ")) {
    problems.push(
      `the build job must run exactly these builds, in order: ${expectedOrder.join(", ")}`,
    );
  }
  for (const [name, checks] of BUILD_SECTIONS) {
    const section = builds.find((build) => build.name === name);
    for (const check of checks) {
      if (
        !section ||
        !new RegExp(`^[ \\t]*run: npm run ${check}[ \\t]*$`, "m").test(section.text)
      ) {
        problems.push(`the "${name}" build section must run ${check} before the next build`);
      }
    }
  }

  // The production builds never carry the e2e flag or hand anything on; the one e2e build does, to both e2e jobs.
  const build = body("build") ?? "";
  if (/NEXT_PUBLIC_E2E_BUILD|build:e2e|upload-artifact/.test(build))
    problems.push("the build job must build exactly like production (no e2e flag, no artifact)");
  const e2eBuild = body("e2e-build") ?? "";
  if (!/npm run build:e2e/.test(e2eBuild))
    problems.push("the e2e-build job must run npm run build:e2e");
  if (!/name:\s*e2e-build\b/.test(e2eBuild) || !/retention-days:\s*1\s*$/m.test(e2eBuild))
    problems.push("the e2e build artifact must be named e2e-build and live one day");
  if (!/include-hidden-files:\s*true/.test(e2eBuild) || !/!\.next\/cache/.test(e2eBuild))
    problems.push("the e2e build artifact must include .next without its cache");
  for (const name of jobs.filter((job) => !["e2e-build", "deploy", "ci"].includes(job)))
    if (
      /actions\/upload-artifact[^\n]*\n(?:[^\n]*\n){0,3}\s+name:\s*e2e-build/.test(body(name) ?? "")
    )
      problems.push(`only the e2e-build job may upload the e2e build (found in ${name})`);

  const e2e = body("e2e") ?? "";
  if (
    !/^ {4}timeout-minutes: 45$/m.test(e2e) ||
    !/^ {8}timeout-minutes: 30$/m.test(stepsOf(e2e, "E2E (${{ matrix.project }})")[0] ?? "")
  )
    problems.push(
      "the e2e budget must allow 30 minutes of tests and 15 minutes of setup and reporting",
    );
  if (!jobNeeds(e2e).includes("e2e-build"))
    problems.push("the e2e job must need the e2e-build job");
  const matrix = [...e2e.matchAll(/^ {10}- project:\s*(\S+)\s*\n {12}browser:\s*(\S+)\s*$/gm)].map(
    (m) => `${m[1]}:${m[2]}`,
  );
  if (
    matrix.join() !== "phone:webkit,desktop:chromium" ||
    (e2e.match(/- project:/g) ?? []).length !== 2
  )
    problems.push(
      "the e2e matrix must be exactly phone on webkit (a real iPhone profile) and desktop on chromium",
    );
  if (
    !/BROWSER:\s*\$\{\{\s*matrix\.browser\s*\}\}/.test(e2e) ||
    !/npx playwright install-deps "\$BROWSER"/.test(e2e) ||
    !/npx playwright install "\$BROWSER"/.test(e2e)
  )
    problems.push("each e2e job must install its own browser (matrix.browser)");
  if (
    !/for attempt in 1 2/.test(e2e) ||
    !/timeout --kill-after=30s 5m npx playwright install-deps/.test(e2e) ||
    !/Playwright dependency install timed out/.test(e2e)
  )
    problems.push("the Playwright dependency install needs one bounded timeout retry");
  const primaryArchiveStep = [
    "- name: Use Ubuntu primary archive for Playwright dependencies",
    "shell: bash",
    "run: |",
    "test -f /etc/apt/apt-mirrors.txt",
    "printf '%s\\tpriority:1\\n%s\\tpriority:2\\n' 'https://archive.ubuntu.com/ubuntu/' 'https://security.ubuntu.com/ubuntu/' | sudo tee /etc/apt/apt-mirrors.txt >/dev/null",
    "grep -Ex 'https://archive\\.ubuntu\\.com/ubuntu/[[:space:]]+priority:1' /etc/apt/apt-mirrors.txt",
    "grep -Ex 'https://security\\.ubuntu\\.com/ubuntu/[[:space:]]+priority:2' /etc/apt/apt-mirrors.txt",
  ];
  if (
    JSON.stringify(stepLines(e2e, "Use Ubuntu primary archive for Playwright dependencies")) !==
    JSON.stringify(primaryArchiveStep)
  )
    problems.push(
      "the e2e jobs must prefer Ubuntu's primary signed archive before its security endpoint for Playwright dependencies",
    );
  if (!/key:\s*playwright-[^\n]*matrix\.browser/.test(e2e))
    problems.push("the Playwright cache key must include the browser");
  const cacheKey = (stepLines(e2e, "Cache Playwright browsers") ?? [])
    .map((line) => line.replace(/\s+#.*$/, ""))
    .find((line) => line.startsWith("key:"));
  const imageStep = stepLines(e2e, "Playwright version") ?? [];
  if (
    !cacheKey?.includes("steps.playwright.outputs.image") ||
    !imageStep.includes("id: playwright") ||
    !imageStep.some((line) => /^echo "image=\$\{ImageOS:\?\}" >> "\$GITHUB_OUTPUT"$/.test(line))
  )
    problems.push("the Playwright cache key must include the runner image (ImageOS)");
  if (/(?:^|[\s{,])["']?exclude["']?[ \t]*:/m.test(e2e))
    problems.push("the e2e matrix must not exclude any project");
  if (!/fail-fast:\s*false/.test(e2e))
    problems.push("the e2e matrix must not cancel one project when the other fails");
  if (/^ {6}max-parallel:/m.test(e2e))
    problems.push("the e2e projects must run at the same time (no max-parallel)");
  if (!/actions\/download-artifact@[0-9a-f]{40}[\s\S]*name:\s*e2e-build/.test(e2e))
    problems.push("the e2e job must download the e2e build");
  if (!/E2E_PREBUILT:\s*"1"/.test(e2e))
    problems.push("the e2e job must start the downloaded build (E2E_PREBUILT)");
  if (!/FEEDBACK_DESIGN_SHOTS:\s*test-results\/feedback-design/.test(e2e))
    problems.push("the e2e job must preserve the feedback design matrix in its artifact");
  if (!/npm run test:e2e -- --project="\$E2E_PROJECT"/.test(e2e))
    problems.push("the e2e job must run npm run test:e2e for its own project");
  if (/--shard|workers/.test(e2e))
    problems.push("the e2e job runs its project whole, on one worker");

  // A job that runs AFTER a job which can be skipped (a heavy job in quick mode, or the bridge on a push) gets an implicit success() unless its
  // if names a status function, and that is false when any ancestor was skipped. Only `ci` and `deploy` do that on purpose.
  const needsOf = new Map(jobs.map((name) => [name, jobNeeds(body(name) ?? "")]));
  const ancestors = (name: string, seen = new Set<string>()): Set<string> => {
    for (const parent of needsOf.get(name) ?? [])
      if (!seen.has(parent)) {
        seen.add(parent);
        ancestors(parent, seen);
      }
    return seen;
  };
  for (const name of jobs) {
    if ((HEAVY_JOBS as readonly string[]).includes(name)) continue;
    if (![...ancestors(name)].some((parent) => (HEAVY_JOBS as readonly string[]).includes(parent)))
      continue;
    const condition = /^ {4}if:\s*(.*)$/m.exec(body(name) ?? "")?.[1] ?? "";
    if (!/(?:^|[\s{(&|])(?:always\(\)|!cancelled\(\))/.test(condition))
      problems.push(
        `the ${name} job runs after a job that can be skipped, so its if needs a status function (always() or !cancelled())`,
      );
  }

  // A skipped step leaves its job green, so no step a pull request reaches may be conditional except to run after a failure.
  for (const name of jobs.filter((job) => job !== "deploy")) {
    const conditions = (body(name) ?? "").matchAll(/^(?: {6}- | {8})if:\s*(.*)$/gm);
    if ([...conditions].some((match) => match[1] !== "always()"))
      problems.push(`no step in the ${name} job may be skipped (only if: always() is allowed)`);
  }

  // The summary: the one required check.
  const ci = body("ci") ?? "";
  const needs = jobNeeds(ci);
  for (const name of SUMMARY_NEEDS)
    if (!needs.includes(name)) problems.push(`the ci job must need ${name}`);
  if (needs.some((name) => !(SUMMARY_NEEDS as readonly string[]).includes(name)))
    problems.push("the ci job may need only the jobs it summarises");
  if (!/^ {4}if:\s*always\(\)\s*$/m.test(ci))
    problems.push("the ci job must always run (if: always())");
  if (/^ {4}if:/m.test(ci) && !/^ {4}if:\s*always\(\)\s*$/m.test(ci))
    problems.push("the ci job must not be skippable");
  const script = stepScript(ci, "Every job must have succeeded");
  if (
    !/^ {10}NEEDS: \$\{\{ toJSON\(needs\) \}\}$/m.test(ci) ||
    !/^ {10}MODE: \$\{\{ needs\.mode\.outputs\.mode \}\}$/m.test(ci)
  )
    problems.push("the ci summary must read the real job results and mode");
  const developOnly = 'pull_request) [ "$GITHUB_BASE_REF" = develop ] || fail';
  if (!script.includes(developOnly) || !script.includes('*) fail "unexpected event"'))
    problems.push("the ci summary may validate only a push or a pull request into develop");
  if (
    !script.includes(
      'if [ "$GITHUB_EVENT_NAME" = pull_request ] && [ "$GITHUB_BASE_REF" = main ] && [ "$(result bridge)" = success ]; then',
    ) ||
    script.indexOf("= pull_request ]") > script.indexOf(developOnly)
  )
    problems.push("the ci summary may pass a pull request only into main with a successful bridge");
  for (const piece of ["quick)", "full)", "fail"])
    if (!script.includes(piece))
      problems.push(`the ci summary must handle ${piece.replace(")", "")}`);
  if (/\breused\b/.test(script))
    problems.push("the ci summary must not accept skipped heavy jobs (no reused mode)");

  const deploy = body("deploy");
  if (deploy) {
    if (!jobNeeds(deploy).includes("ci") || jobNeeds(deploy).length !== 1)
      problems.push("the deploy job must need ci, and only ci");
    // The condition is exactly these terms, joined by &&. A status function is required: without one the job gets an implicit
    // success() that fails when any ancestor was skipped, and a push skips the bridge job behind `ci` (#105).
    const condition = (/^ {4}if:\s*(.*)$/m.exec(deploy)?.[1] ?? "")
      .replace(/^\$\{\{\s*/, "")
      .replace(/\s*\}\}$/, "")
      .trim();
    const terms = condition.split("&&").map((term) => term.trim());
    if (condition.includes("||")) problems.push("the deploy job's condition must not use ||");
    if (!terms.includes("!cancelled()") && !terms.includes("always()"))
      problems.push(
        "the deploy job needs a status function (!cancelled()) in its if, or a push (bridge skipped) never deploys",
      );
    if (!terms.includes("needs.ci.result == 'success'"))
      problems.push(
        "the deploy job must be gated on ci's own result (needs.ci.result == 'success')",
      );
    if (
      !terms.includes("github.event_name == 'push'") ||
      !terms.includes("github.ref == 'refs/heads/develop'")
    )
      problems.push("the deploy job must run only for a push to develop");
    const allowed = new Set([
      "!cancelled()",
      "always()",
      "needs.ci.result == 'success'",
      "github.event_name == 'push'",
      "github.ref == 'refs/heads/develop'",
    ]);
    if (terms.some((term) => !allowed.has(term)))
      problems.push(
        "the deploy job's condition may hold only the status function, ci's result and the push/develop guard",
      );
    if (!/uses:\s*\.\/\.github\/workflows\/deploy-vercel\.yml\s*$/m.test(deploy))
      problems.push("the deploy job must call the deploy workflow in this repository");
    if (!/secrets:\s*inherit/.test(deploy))
      problems.push("the deploy job must pass its secrets to the called workflow");
    if (/with:/.test(deploy)) problems.push("the deploy job must pass no inputs (no release_sha)");
    if (/\bsleep\b|gh run/.test(deploy)) problems.push("the deploy job must not poll for CI");
  }
  if ((workflow.match(/secrets:\s*inherit/g) ?? []).length > 1)
    problems.push("secrets may be inherited by the deploy job only");
  return problems;
}

/** The text of every step whose name or command contains `needle` (each from its `- name:` line to the next step). */
function stepsOf(job: string, needle: string): string[] {
  return job
    .split(/^(?= {6}(?:- |#))/m)
    .filter((chunk) => /^ {6}- /.test(chunk) && chunk.includes(needle));
}

/**
 * The locked Vercel CLI (#208): tools/vercel-cli/package.json names the exact version the workflow pins, the lockfile resolves
 * that version, and every package in the lockfile has an integrity hash and comes from the npm registry. Returns the broken rules.
 * The only other dependencies allowed are the fixed releases harden.mjs loads instead of old bundled libraries (#663): npm aliases
 * named `fixed-*`, each at an exact version.
 */
export function checkVercelCliLock(
  workflow: string,
  packageJson: string,
  lockJson: string,
): string[] {
  const problems: string[] = [];
  const pinned = /VERCEL_CLI_VERSION:\s*(\d+\.\d+\.\d+)\b/.exec(workflow)?.[1];
  let pkg: { dependencies?: Record<string, string> };
  let lock: { lockfileVersion?: number; packages?: Record<string, Record<string, unknown>> };
  try {
    pkg = JSON.parse(packageJson);
    lock = JSON.parse(lockJson);
  } catch {
    return ["tools/vercel-cli/package.json or package-lock.json is not valid JSON"];
  }
  if (!pinned) problems.push("the workflow does not pin VERCEL_CLI_VERSION");
  const fixedRelease = /^npm:(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+$/;
  const dependencies = Object.entries(pkg.dependencies ?? {}).filter(
    ([name, spec]) => !(/^fixed-[a-z0-9-]+$/.test(name) && fixedRelease.test(spec)),
  );
  if (
    dependencies.length !== 1 ||
    dependencies[0][0] !== "vercel" ||
    dependencies[0][1] !== pinned
  ) {
    problems.push(
      "tools/vercel-cli/package.json must depend on exactly vercel at the version the workflow pins (plus exact fixed-* releases)",
    );
  }
  const packages = lock.packages ?? {};
  if (packages["node_modules/vercel"]?.version !== pinned) {
    problems.push(
      "tools/vercel-cli/package-lock.json must resolve vercel to the version the workflow pins",
    );
  }
  if (Object.keys(packages).length < 2)
    problems.push("tools/vercel-cli/package-lock.json has no locked dependency graph");
  const entries = Object.entries(packages).filter(([name, entry]) => name !== "" && !entry.link);
  const unhashed = entries.filter(
    ([, entry]) => typeof entry.integrity !== "string" || entry.integrity === "",
  );
  if (unhashed.length > 0) {
    problems.push(
      `${unhashed.length} package(s) in the Vercel CLI lockfile have no integrity hash (first: ${unhashed[0][0]})`,
    );
  }
  const elsewhere = entries.filter(
    ([, entry]) =>
      typeof entry.resolved !== "string" ||
      !entry.resolved.startsWith("https://registry.npmjs.org/"),
  );
  if (elsewhere.length > 0) {
    problems.push(
      `${elsewhere.length} package(s) in the Vercel CLI lockfile do not come from the npm registry (first: ${elsewhere[0][0]})`,
    );
  }
  return problems;
}
