import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALIAS_HEAD_STEP,
  checkCiWorkflow,
  workflowDirProblems,
  checkDeployWorkflow,
  checkVercelConfig,
  checkVercelCliLock,
  ciJob,
  MIN_CI_TIMEOUT_MINUTES,
  stepScript,
  stepLines,
  dependabotProblems,
  unpinnedActions,
} from "./workflow-check";

const DIR = join(process.cwd(), ".github", "workflows");
const deploy = readFileSync(join(DIR, "deploy-vercel.yml"), "utf8");
const ci = readFileSync(join(DIR, "ci.yml"), "utf8");
const vercelConfig = readFileSync("vercel.json", "utf8");

/** The real file with one edit; the edit must change something, so a mutant cannot silently be a no-op. */
function mutate(from: string | RegExp, to: string): string {
  const mutated = deploy.replace(from, to);
  expect(mutated).not.toBe(deploy);
  return mutated;
}

/** Adds an environment to the `gate` job only, anchored on `  gate:` so a job above it cannot be retargeted. */
function withGateEnvironment(text: string): string {
  const mutated = text.replace(
    /(^ {2}gate:\n(?:(?! {2}\S).*\n)*? {4}runs-on: [^\n]+\n)/m,
    "$1    environment: production\n",
  );
  expect(mutated).not.toBe(text);
  return mutated;
}

describe("the real workflows", () => {
  it.each(readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name)))(
    "%s pins every action to a full commit SHA",
    (file) => {
      expect(unpinnedActions(readFileSync(join(DIR, file), "utf8"))).toEqual([]);
    },
  );

  it("the workflow directory holds only the two checked files (#455)", () => {
    expect(workflowDirProblems(readdirSync(DIR).filter((name) => name !== ".DS_Store"))).toEqual(
      [],
    );
    expect(workflowDirProblems(["ci.yml", "deploy-vercel.yml", "prod-smoke.yml"])).toEqual([
      expect.stringContaining("prod-smoke.yml: not an allowed workflow file"),
    ]);
    expect(workflowDirProblems(["ci.yml"])).toEqual([
      ".github/workflows/deploy-vercel.yml is missing",
    ]);
  });

  it("deploy-vercel.yml keeps its safety contract", () => {
    expect(checkDeployWorkflow(deploy)).toEqual([]);
  });

  it("vercel.json keeps dependency installation out of vercel build", () => {
    expect(checkVercelConfig(vercelConfig)).toEqual([]);
    expect(checkVercelConfig('{"framework":"nextjs"}').join("\n")).toMatch(/installCommand/);
    expect(
      checkVercelConfig('{"framework":"nextjs","installCommand":"npm ci"}').join("\n"),
    ).toMatch(/empty string/);
  });
});
describe("withGateEnvironment fixture", () => {
  it("still targets gate when another job is inserted above it", () => {
    const deploy = readFileSync(join(DIR, "deploy-vercel.yml"), "utf8");
    const withJob = deploy.replace(
      /^ {2}gate:\n/m,
      "  lint:\n    runs-on: ubuntu-24.04\n    steps: []\n  gate:\n",
    );
    expect(withJob).not.toBe(deploy);
    const mutated = withGateEnvironment(withJob);
    expect(mutated).toMatch(/^ {2}gate:\n(?:.*\n)*? {4}environment: production\n/m);
    expect(mutated).not.toMatch(/^ {2}lint:\n(?:(?! {2}\S).*\n)*? {4}environment:/m);
  });
});

describe("unpinnedActions", () => {
  it.each([
    ["a tag", "      - uses: actions/checkout@v4"],
    ["a branch", "      - uses: actions/checkout@main"],
    ["a short SHA", "      - uses: actions/checkout@3d3c42e"],
    ["no ref", "        uses: actions/checkout"],
  ])("flags %s, naming only the line", (_name, line) => {
    expect(unpinnedActions(`steps:\n${line}\n`)).toEqual([
      "line 2: an action is not pinned to a full commit SHA",
    ]);
  });

  it("accepts a full SHA (with a trailing comment) and a local action", () => {
    const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    expect(
      unpinnedActions(`  - uses: actions/checkout@${sha} # v7\n  - uses: ./local-action\n`),
    ).toEqual([]);
  });
});

/** The real workflow with the injection step moved to after the env check (wrong order). */
function movedInjection(): string {
  const block = /( {6}# `vercel pull`[\s\S]*?inject-deploy-secrets\.ts[^\n]*\n\n)/.exec(
    deploy,
  )?.[1];
  expect(block).toBeTruthy();
  const anchor = "      # The root install above already populated node_modules.";
  expect(deploy).toContain(anchor);
  return deploy.replace(block as string, "").replace(anchor, `${block}${anchor}`);
}

/** The real workflow with the whole alias section moved in front of the first smoke test (wrong order). */
function aliasBeforeSmoke(): string {
  const start = deploy.indexOf("      # ---- the stable Preview alias");
  expect(start).toBeGreaterThan(0);
  const block = deploy.slice(start);
  const withoutBlock = deploy.slice(0, start).trimEnd() + "\n";
  const smoke = "      - name: Smoke test\n";
  expect(withoutBlock).toContain(smoke);
  return withoutBlock.replace(smoke, `${block}\n${smoke}`);
}

describe("checkDeployWorkflow: each rule fails when its line is broken", () => {
  it.each([
    [
      "repository-token package access is added",
      mutate(
        "  actions: read # to read the `ci` result for this commit",
        "  actions: read # to read the `ci` result for this commit\n  packages: read",
      ),
      /must not grant the repository token package access/,
    ],
    [
      "the retired package secret returns on an install",
      mutate(
        "        run: node scripts/public-install.mjs",
        "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGES_TOKEN }}\n        run: node scripts/public-install.mjs",
      ),
      /must not reference any package credential/,
    ],
    [
      "the new package secret appears in the deploy workflow",
      mutate(
        "      - name: Build\n        run:",
        "      - name: Build\n        env:\n          X: ${{ secrets.REVIEWED_PACKAGE_READ }}\n        run:",
      ),
      /must not reference any package credential/,
    ],
    [
      "an npm cache is restored for the deploy",
      mutate(
        /(    environment: \$\{\{ needs\.gate\.outputs\.target \}\}[\s\S]*?)package-manager-cache: false\n/,
        "$1cache: npm\n",
      ),
      /must not restore or save an npm cache/,
    ],
    [
      "a plain root npm ci comes back",
      mutate(
        "        run: node scripts/public-install.mjs",
        "        run: npm ci --ignore-scripts",
      ),
      /only through scripts\/public-install\.mjs/,
    ],
    [
      "the anonymous install is limited to Production again",
      mutate(
        "        run: node scripts/public-install.mjs",
        "        if: env.TARGET == 'production'\n        run: node scripts/public-install.mjs",
      ),
      /anonymous public install step must be exactly as reviewed/,
    ],
    [
      "the release gate runs on whatever Node the runner image has",
      mutate(
        /      # The gate runs TypeScript[^\n]*\n      - uses: actions\/setup-node@[^\n]*\n(?: {8,}[^\n]*\n)+\n/,
        "",
      ),
      /release gate runs TypeScript on the Node pinned in \.nvmrc/,
    ],
    [
      "the anonymous install is removed",
      mutate(/      - name: Install without package credential\n.*\n\n/, ""),
      /anonymous public install step must be exactly as reviewed/,
    ],
    [
      "the Preview refusal comes back",
      mutate(
        "      - name: Install without package credential\n        run: node scripts/public-install.mjs\n",
        "      - name: Install without package credential\n        run: node scripts/public-install.mjs\n\n      - name: Preview needs the private SDK (fail closed)\n        if: env.TARGET == 'preview'\n        run: exit 1\n",
      ),
      /Preview must not refuse/,
    ],
    [
      "Preview installs with a credentialed npm ci instead",
      mutate(
        "        run: node scripts/public-install.mjs",
        "        env:\n          NODE_AUTH_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n        run: node scripts/public-install.mjs",
      ),
      /must not reference any package credential/,
    ],
    [
      "dependency scripts run before the anonymous install",
      mutate(
        "      - name: Install without package credential\n",
        "      - name: Run install scripts without package credential\n        run: npm rebuild esbuild unrs-resolver && node scripts/install-hooks.mjs\n\n      - name: Install without package credential\n",
      ),
      /must run before any dependency script/,
    ],
    [
      "vercel build receives the package token",
      mutate(
        "      - name: Build\n        run:",
        "      - name: Build\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGES_TOKEN }}\n        run:",
      ),
      /vercel build and everything it launches must not receive/,
    ],
    [
      "the build-time package credential guard is removed",
      mutate("          npx tsx scripts/check-package-credentials.ts\n", ""),
      /vercel build must fail closed when a package credential is present/,
    ],
    [
      "the Preview check scanning only the output, which holds no server code",
      mutate(
        "run: npm run check:preview-feedback-in-build -- .vercel/output .next",
        "run: npm run check:preview-feedback-in-build -- .vercel/output",
      ),
      /exact Vercel Preview artifact must prove feedback UI and SDK are present/,
    ],
    [
      "the Production check scanning only the output, which holds no server code",
      mutate(
        "run: npm run check:production-feedback-in-build -- .vercel/output .next",
        "run: npm run check:production-feedback-in-build -- .vercel/output",
      ),
      /exact Vercel Production artifact must prove feedback UI and SDK are present/,
    ],
    [
      "the exact Preview artifact check is removed",
      mutate(
        /      - name: Preview contains feedback UI and browser SDK\n        if: env\.TARGET == 'preview'\n        run: npm run check:preview-feedback-in-build -- \.vercel\/output \.next\n/,
        "",
      ),
      /exact Vercel Preview artifact must prove feedback UI and SDK are present/,
    ],
    [
      "the Production positive feedback check runs on Preview",
      mutate(
        "        if: env.TARGET == 'production'\n        run: npm run check:production-feedback-in-build",
        "        if: env.TARGET == 'preview'\n        run: npm run check:production-feedback-in-build",
      ),
      /Production artifact must prove feedback UI and SDK are present/,
    ],
    [
      "the Production positive feedback check is replaced by the negative one",
      mutate(
        "run: npm run check:production-feedback-in-build -- .vercel/output .next",
        "run: npm run check:no-feedback-in-build -- .vercel/output .next",
      ),
      /Production artifact must prove feedback UI and SDK are present/,
    ],
    [
      "the Production client bundle scan is removed",
      mutate(
        /      - name: Production client bundle holds no secret or server-only code\n(?: {8}.*\n)+/,
        "",
      ),
      /Production client bundle must be scanned/,
    ],
    [
      "a production build that does not switch feedback on",
      mutate("FEEDBACK_PRODUCTION_BUILD=1 FEEDBACK_SCREENSHOTS=0", "FEEDBACK_SCREENSHOTS=0"),
      /production build must set FEEDBACK_PRODUCTION_BUILD=1/,
    ],
    [
      "the Preview build also switches Production feedback on",
      mutate("; else vercel build; fi", "; else FEEDBACK_PRODUCTION_BUILD=1 vercel build; fi"),
      /only the production build line may set FEEDBACK_PRODUCTION_BUILD/,
    ],
    [
      "the Production capture exclusion check is weakened",
      mutate(
        "        run: npm run check:no-capture-in-build -- .vercel/output\n",
        "        run: echo skipped-capture-check\n",
      ),
      /exact Vercel Production artifact must prove screenshot capture is absent/,
    ],
    [
      "dependency scripts receive the package token",
      mutate(
        "      - name: Run install scripts without package credential\n        run:",
        "      - name: Run install scripts without package credential\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGES_TOKEN }}\n        run:",
      ),
      /dependency lifecycle scripts must run once/,
    ],
    [
      "the locked Vercel CLI install receives the package token",
      mutate(
        "      - name: Install the locked Vercel CLI\n        run:",
        "      - name: Install the locked Vercel CLI\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGES_TOKEN }}\n        run:",
      ),
      /locked Vercel CLI install must not receive/,
    ],
    [
      "a push triggers the deploy directly",
      mutate("on:\n", "on:\n  push:\n    branches:\n      - develop\n"),
      /push must not trigger/,
    ],
    ["not callable from ci.yml", mutate("  workflow_call:", "  other_call:"), /workflow_call/],
    ["no manual trigger", mutate("  workflow_dispatch:", "  other_trigger:"), /workflow_dispatch/],
    [
      "a polling wait for CI",
      mutate(
        "        run: npx tsx scripts/require-ci.ts",
        "        run: sleep 30; npx tsx scripts/require-ci.ts",
      ),
      /poll or wait/,
    ],
    [
      "the CI check runs for previews too",
      mutate("        if: github.event_name == 'workflow_dispatch'\n", ""),
      /guard the manual/,
    ],
    [
      "the CI check is not the exact-commit script",
      mutate("scripts/require-ci.ts", "scripts/other.ts"),
      /require-ci/,
    ],
    ["a pull request trigger", mutate("on:\n", "on:\n  pull_request:\n"), /pull request/],
    [
      "the production gate accepting any event",
      mutate(
        'scripts/require-ci.ts "$GITHUB_SHA"',
        'scripts/require-ci.ts --any-event "$GITHUB_SHA"',
      ),
      /only a push run on main counts/,
    ],
    ["inherited secrets", `${deploy}\n    secrets: inherit\n`, /inherited/],
    [
      "a production build that does not force screenshots off",
      mutate("FEEDBACK_SCREENSHOTS=0 vercel build --prod", "vercel build --prod"),
      /production build must set FEEDBACK_SCREENSHOTS=0/,
    ],
    [
      "the gate reads a secret",
      mutate(
        "        run: node --experimental-strip-types scripts/release-gate.ts",
        "        env:\n          TOKEN: ${{ secrets.VERCEL_TOKEN }}\n        run: node --experimental-strip-types scripts/release-gate.ts",
      ),
      /gate job must not read/,
    ],
    [
      "the gate has an environment",
      withGateEnvironment(deploy),
      /gate job must not use a GitHub environment/,
    ],
    [
      "the gate is skipped",
      mutate("scripts/release-gate.ts", "scripts/other.ts"),
      /run the dependency-free release gate/,
    ],
    [
      "context interpolated into a shell",
      mutate(
        "run: node --experimental-strip-types scripts/release-gate.ts",
        "run: echo ${{ inputs.release_sha }}; node --experimental-strip-types scripts/release-gate.ts",
      ),
      /never interpolate/,
    ],
    ["the deploy job skips the gate", mutate("    needs: gate\n", ""), /need the gate/],
    [
      "a fixed environment",
      mutate("environment: ${{ needs.gate.outputs.target }}", "environment: production"),
      /environment must be the target/,
    ],
    [
      "TARGET not from the gate",
      mutate("      TARGET: ${{ needs.gate.outputs.target }}", "      TARGET: production"),
      /TARGET must come from the gate/,
    ],
    ["the raw seed command", mutate("db:seed:preview", "db:seed"), /only `db:seed:preview`/],
    [
      "an unconditional seed",
      mutate(/(- name: Seed synthetic data[^\n]*\n)\s+if: env\.TARGET == 'preview'\n/, "$1"),
      /seed step must run only when TARGET is preview/,
    ],
    [
      "no secret injection step",
      mutate(
        / {6}- name: Inject deployment secrets[\s\S]*?inject-deploy-secrets\.ts[^\n]*\n\n/,
        "",
      ),
      /injection step is missing/,
    ],
    ["the injection after the env check", movedInjection(), /after vercel pull and before/],
    [
      "an injection restricted to Preview",
      mutate(
        /(- name: Inject deployment secrets[^\n]*\n)/,
        "$1        if: env.TARGET == 'preview'\n",
      ),
      /must run for both Preview and Production/,
    ],
    [
      "an injected value from a variable",
      mutate(
        "OWNER_EMAIL_ALLOWLIST: ${{ secrets.OWNER_EMAIL_ALLOWLIST }}",
        "OWNER_EMAIL_ALLOWLIST: ${{ vars.OWNER_EMAIL_ALLOWLIST }}",
      ),
      /OWNER_EMAIL_ALLOWLIST must be injected from secrets/,
    ],
    [
      "an injected literal value",
      mutate(
        "NEON_AUTH_COOKIE_SECRET: ${{ secrets.NEON_AUTH_COOKIE_SECRET }}",
        "NEON_AUTH_COOKIE_SECRET: hunter2",
      ),
      /NEON_AUTH_COOKIE_SECRET must be injected from secrets|secrets\.\* only/,
    ],
    ...(
      [
        ["read from a variable", "${{ vars.FRAMEBRIAR_CREDENTIAL_KEYS }}"],
        ["handed to every target", "${{ secrets.FRAMEBRIAR_CREDENTIAL_KEYS }}"],
        [
          "handed to production",
          "${{ needs.gate.outputs.target == 'production' && secrets.FRAMEBRIAR_CREDENTIAL_KEYS || '' }}",
        ],
      ] as const
    ).map(
      ([what, value]) =>
        [
          `the Framebriar key ring ${what}`,
          mutate(/FRAMEBRIAR_CREDENTIAL_KEYS: .*/, `FRAMEBRIAR_CREDENTIAL_KEYS: ${value}`),
          /FRAMEBRIAR_CREDENTIAL_KEYS must be passed to the injection step for preview only/,
        ] as [string, string, RegExp],
    ),
    [
      "the Framebriar key ring dropped from the injection step",
      mutate(/ +FRAMEBRIAR_CREDENTIAL_KEYS: .*\n/, ""),
      /FRAMEBRIAR_CREDENTIAL_KEYS must be passed to the injection step for preview only/,
    ],
    [
      "the Framebriar key ring read by another step",
      mutate(
        "      - name: Check the deploy environment (names only, no values)\n        id: deploy_env\n        env:",
        "      - name: Check the deploy environment (names only, no values)\n        id: deploy_env\n        env:\n          LEAK: ${{ secrets.FRAMEBRIAR_CREDENTIAL_KEYS }}",
      ),
      /secrets\.FRAMEBRIAR_CREDENTIAL_KEYS must be read only by the secret injection step/,
    ],
    [
      "the project settings never printed",
      mutate("scripts/print-project-settings.ts", "scripts/other.ts"),
      /project settings must be printed after vercel pull and before the build/,
    ],
    [
      "no check of the build output",
      mutate("scripts/check-build-output.ts", "scripts/other.ts"),
      /build output check must run after the build and before the deploy/,
    ],
    [
      "a head check that compares the run with itself (the judge's mutant 1)",
      mutate(/head=\$\(gh api [^\n]*\)\n/, "head=$GITHUB_SHA\n"),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "a head read from main (the judge's mutant 2)",
      mutate("git/ref/heads/develop", "git/ref/heads/main"),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "a head read with the wrong jq field",
      mutate("--jq .object.sha", "--jq .object.type"),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "a head check that compares another variable",
      mutate('check-alias-head.ts "$GITHUB_SHA" "$head"', 'check-alias-head.ts "$head" "$head"'),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "a head check with an extra environment variable",
      mutate(
        "GH_TOKEN: ${{ github.token }}\n        run: |\n          head=",
        "GH_TOKEN: ${{ github.token }}\n          EXTRA: 1\n        run: |\n          head=",
      ),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "a head check using a secret token",
      mutate(
        "GH_TOKEN: ${{ github.token }}\n        run: |\n          head=",
        "GH_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n        run: |\n          head=",
      ),
      /develop head check step must be exactly as reviewed|exactly four steps/,
    ],
    [
      "a head check that does something else afterwards",
      mutate(
        'npx tsx scripts/check-alias-head.ts "$GITHUB_SHA" "$head"',
        'npx tsx scripts/check-alias-head.ts "$GITHUB_SHA" "$head" || true',
      ),
      /develop head check step must be exactly as reviewed/,
    ],
    [
      "an alias pointed at a fixed URL (the judge's mutant 3)",
      mutate(
        "DEPLOY_URL: ${{ steps.deploy.outputs.url }}\n        run: npx tsx scripts/assign-alias.ts",
        "DEPLOY_URL: https://old-build.vercel.app\n        run: npx tsx scripts/assign-alias.ts",
      ),
      /alias assignment step must be exactly as reviewed/,
    ],
    [
      "an extra argument to the alias script",
      mutate(
        'scripts/assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
        'scripts/assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS" other.vercel.app',
      ),
      /alias assignment step must be exactly as reviewed/,
    ],
    [
      "an alias step with an extra command",
      mutate(
        'assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"\n\n      - name: Smoke test the alias',
        'assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"\n          curl -s https://example.test\n\n      - name: Smoke test the alias',
      ),
      /alias assignment step must be exactly as reviewed/,
    ],
    [
      "an alias smoke test that is allowed to fail",
      mutate(
        'smoke-test.ts "https://${PREVIEW_ALIAS}"',
        'smoke-test.ts "https://${PREVIEW_ALIAS}" || true',
      ),
      /alias smoke test step must be exactly as reviewed/,
    ],
    [
      "an alias smoke test with a different condition",
      mutate(
        "- name: Smoke test the alias\n        if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'",
        "- name: Smoke test the alias\n        if: env.TARGET == 'preview'",
      ),
      /alias smoke test step must be exactly as reviewed/,
    ],
    // ---- Production is staged and verified, never promoted ----
    [
      "the live record removed",
      mutate(/ {6}- name: Record the live Production deployment[\s\S]*?record\n\n/, ""),
      /live deployment record step must be exactly as reviewed/,
    ],
    [
      "the live record allowed to fail",
      mutate("staged-production.ts record", "staged-production.ts record || true"),
      /live deployment record step must be exactly as reviewed/,
    ],
    [
      "the live record moved after the migration",
      (() => {
        const step = / {6}- name: Record the live Production deployment[\s\S]*?record\n\n/;
        return mutate(step, "").replace(
          "      - name: Smoke test\n",
          `${step.exec(deploy)?.[0]}      - name: Smoke test\n`,
        );
      })(),
      /the order must be: live record, migration/,
    ],
    [
      "a deploy that runs after a failed live record",
      mutate("        id: deploy\n", "        id: deploy\n        if: always()\n"),
      /deploy step must be exactly as reviewed|no step may run after a failure/,
    ],
    [
      "a production deploy without --skip-domain",
      mutate("--prod --skip-domain", "--prod"),
      /must be staged with --skip-domain/,
    ],
    [
      "the verification without its recorded-id guard",
      mutate(" && steps.live.outputs.id != ''", ""),
      /staged verification step must be exactly as reviewed/,
    ],
    [
      "the verification that no longer runs after a failed deploy",
      mutate("if: always() && env.TARGET", "if: env.TARGET"),
      /staged verification step must be exactly as reviewed/,
    ],
    [
      "the verification told the job succeeded",
      mutate("JOB_STATUS: ${{ job.status }}", "JOB_STATUS: success"),
      /staged verification step must be exactly as reviewed/,
    ],
    [
      "the verification removed",
      mutate(/ {6}- name: Verify the staged Production deployment[\s\S]*?verify\n\n/, ""),
      /staged verification step must be exactly as reviewed/,
    ],
    ...[
      'vercel promote "$DEPLOY_URL"',
      "vercel rollback",
      'vercel alias set "$DEPLOY_URL" "$PRODUCTION_ALIAS"',
      "curl -X POST https://api.vercel.com/v10/projects/p/promote/d",
    ].map(
      (command) =>
        [
          `a step running ${command}`,
          `${deploy.trimEnd()}\n      - name: Move live\n        run: ${command}\n`,
          /never promotes, rolls back or calls the Vercel API inline/,
        ] as [string, string, RegExp],
    ),
    [
      "another Production alias",
      mutate("PRODUCTION_ALIAS: packed-smart.vercel.app", "PRODUCTION_ALIAS: other.vercel.app"),
      /PRODUCTION_ALIAS must be packed-smart\.vercel\.app/,
    ],
    [
      "a production deploy that does not label the commit",
      mutate('--skip-domain --meta releaseSha="$GITHUB_SHA"', "--skip-domain"),
      /label the deployment with the release commit/,
    ],
    [
      "the deployment-URL smoke test running for Production (a protected generated address)",
      mutate(
        "      - name: Smoke test\n        if: env.TARGET == 'preview'",
        "      - name: Smoke test",
      ),
      /deployment smoke test step must be exactly as reviewed/,
    ],
    [
      "a second step that moves the alias",
      `${deploy.trimEnd()}\n      - name: Move it again\n        run: npx tsx scripts/assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"\n`,
      /alias must be set by exactly one step/,
    ],
    [
      "the alias moved with the vercel CLI again",
      mutate(
        'run: npx tsx scripts/assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
        'run: vercel alias set "$DEPLOY_URL" "$PREVIEW_ALIAS" --token="$VERCEL_TOKEN"',
      ),
      /never the vercel CLI/,
    ],
    [
      "the alias set for something other than the deployed URL",
      mutate(
        'assign-alias.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
        'assign-alias.ts "$OLD_URL" "$PREVIEW_ALIAS"',
      ),
      /assign the deployed URL to PREVIEW_ALIAS/,
    ],
    [
      "the alias set without checking the develop head",
      mutate(
        " && steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN",
        "\n        env:\n          VERCEL_TOKEN",
      ),
      /still the develop head/,
    ],
    [
      "the alias set for a production run too",
      mutate(
        "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN",
        "if: steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN",
      ),
      /still the develop head/,
    ],
    [
      "the cleanup run for production too",
      mutate(
        "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n          DEPLOY_URL: ${{ steps.deploy.outputs.url }}\n        run: npx tsx scripts/cleanup-previews.ts",
        "if: steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n          DEPLOY_URL: ${{ steps.deploy.outputs.url }}\n        run: npx tsx scripts/cleanup-previews.ts",
      ),
      /Preview cleanup step must be exactly as reviewed/,
    ],
    [
      "the cleanup run without the alias having moved",
      mutate(
        "if: env.TARGET == 'preview' && steps.alias_head.outputs.assign == 'true'\n        env:\n          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n          DEPLOY_URL: ${{ steps.deploy.outputs.url }}\n        run: npx tsx scripts/cleanup-previews.ts",
        "if: env.TARGET == 'preview'\n        env:\n          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}\n          DEPLOY_URL: ${{ steps.deploy.outputs.url }}\n        run: npx tsx scripts/cleanup-previews.ts",
      ),
      /Preview cleanup step must be exactly as reviewed/,
    ],
    [
      "a cleanup that is allowed to fail the step quietly",
      mutate(
        'run: npx tsx scripts/cleanup-previews.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"',
        'run: npx tsx scripts/cleanup-previews.ts "$DEPLOY_URL" "$PREVIEW_ALIAS" || true',
      ),
      /Preview cleanup step must be exactly as reviewed/,
    ],
    [
      "old deployments removed with the vercel CLI",
      `${deploy.trimEnd()}\n      - name: Tidy\n        run: vercel remove old --yes\n`,
      /never the vercel CLI/,
    ],
    [
      "a second cleanup step",
      `${deploy.trimEnd()}\n      - name: Again\n        run: npx tsx scripts/cleanup-previews.ts "$DEPLOY_URL" "$PREVIEW_ALIAS"\n`,
      /one step, after the alias smoke test/,
    ],
    [
      "a step that runs after a failure",
      mutate(
        "- name: Smoke test the alias\n        if:",
        "- name: Smoke test the alias\n        if: always() &&",
      ),
      /must not move then/,
    ],
    [
      "a step that continues past a failure",
      mutate(
        "- name: Assign the stable Preview alias\n",
        "- name: Assign the stable Preview alias\n        continue-on-error: true\n",
      ),
      /must not move then/,
    ],
    [
      "the develop head check dropped",
      mutate("scripts/check-alias-head.ts", "scripts/other.ts"),
      /order must be: smoke test, develop head check, alias set/,
    ],
    [
      "the alias block moved ahead of the first smoke test",
      aliasBeforeSmoke(),
      /order must be: smoke test, develop head check, alias set/,
    ],
    [
      "no smoke test of the alias itself",
      mutate(
        'scripts/smoke-test.ts "https://${PREVIEW_ALIAS}"',
        'scripts/smoke-test.ts "$DEPLOY_URL"',
      ),
      /alias itself must be smoke-tested/,
    ],
    [
      "a different alias name",
      mutate(
        "PREVIEW_ALIAS: travel-packing-preview.vercel.app",
        "PREVIEW_ALIAS: other-name.vercel.app",
      ),
      /PREVIEW_ALIAS must be travel-packing-preview.vercel.app/,
    ],
    [
      "a seventh Vercel token use",
      `${deploy.trimEnd()}\n        X: \${{ secrets.VERCEL_TOKEN }}\n`,
      /exactly six steps/,
    ],
    [
      "a preview deploy that leaves its target to Vercel",
      mutate("vercel deploy --prebuilt --target=preview", "vercel deploy --prebuilt"),
      /preview deploy must pass --target=preview/,
    ],
    [
      "a production deploy without --prod",
      mutate("vercel deploy --prebuilt --prod", "vercel deploy --prebuilt --target=production"),
      /production deploy must pass --prod/,
    ],
    [
      "no check of where the deployment landed",
      mutate("scripts/check-deploy-target.ts", "scripts/other.ts"),
      /deploy target check must run after the deploy and before the smoke test/,
    ],
    [
      "the target check after the smoke test",
      mutate(/(- name: Check the deployment landed[^\n]*\n\s+run: [^\n]*\n\n)([\s\S]*)$/, "$2\n$1"),
      /deploy target check must run after the deploy and before the smoke test/,
    ],
    [
      "an extra command beside the injection script",
      mutate(
        'run: npx tsx scripts/inject-deploy-secrets.ts ".vercel/.env.${TARGET}.local"',
        'run: npx tsx scripts/inject-deploy-secrets.ts ".vercel/.env.${TARGET}.local" && env',
      ),
      /exactly the injection script/,
    ],
    [
      "the injection script run on a different file",
      mutate(
        'inject-deploy-secrets.ts ".vercel/.env.${TARGET}.local"',
        "inject-deploy-secrets.ts other.env",
      ),
      /exactly the injection script/,
    ],
    [
      "an extra non-secret value in the injection step",
      mutate(
        "NEON_AUTH_COOKIE_SECRET: ${{ secrets.NEON_AUTH_COOKIE_SECRET }}",
        "NEON_AUTH_COOKIE_SECRET: ${{ secrets.NEON_AUTH_COOKIE_SECRET }}\n          EXTRA: ${{ vars.X }}",
      ),
      /secrets\.\* only/,
    ],
    [
      "an injected secret read by another step",
      `${deploy.trimEnd()}\n        X: \${{ secrets.DATABASE_URL }}\n`,
      /secrets\.DATABASE_URL must be read only by the secret injection step/,
    ],
    ["a seventh Vercel token use", `${deploy}\n# ${"secrets"}.VERCEL_TOKEN\n`, /exactly six steps/],
    ["the pooled URL", `${deploy}\n          DATABASE_URL: x\n`, /never the pooled/],
    [
      "no direct URL secret",
      mutate(/secrets\.DATABASE_URL_UNPOOLED/g, "secrets.OTHER"),
      /direct database URL secret/,
    ],
    [
      "the env check removed",
      mutate("check-deploy-env", "other"),
      /check-deploy-env step is missing/,
    ],
    [
      "an unpinned CLI",
      mutate("VERCEL_CLI_VERSION: 64.5.0", "VERCEL_CLI_VERSION: latest"),
      /must be pinned/,
    ],
    ["a moving tag install", `${deploy}\nrun: npm i vercel@latest\n`, /@latest/],
    // ---- the Vercel CLI comes only from its lockfile (#208) ----
    [
      "the old global install back",
      mutate(
        "run: npm ci --prefix tools/vercel-cli --ignore-scripts",
        'run: npm install --global "vercel@${VERCEL_CLI_VERSION}"',
      ),
      /must not be installed with npm install or globally|locked Vercel CLI install step must be exactly as reviewed/,
    ],
    [
      "an ad-hoc install of vercel",
      `${deploy}\n        run: npm install vercel@64.5.0\n`,
      /must not be installed with npm install or globally/,
    ],
    [
      "any global npm install",
      `${deploy}\n        run: npm i -g something\n`,
      /must not be installed with npm install or globally/,
    ],
    [
      "vercel run through npx",
      `${deploy}\n        run: npx vercel deploy\n`,
      /must not be run with npx/,
    ],
    [
      "the locked install without --ignore-scripts",
      mutate(
        "npm ci --prefix tools/vercel-cli --ignore-scripts",
        "npm ci --prefix tools/vercel-cli",
      ),
      /locked Vercel CLI install step must be exactly as reviewed/,
    ],
    [
      "the locked install replaced by npm install",
      mutate(
        "npm ci --prefix tools/vercel-cli --ignore-scripts",
        "npm install --prefix tools/vercel-cli --ignore-scripts",
      ),
      /must not be installed with npm install or globally|exactly as reviewed/,
    ],
    [
      "the CLI not hardened",
      mutate("run: node tools/vercel-cli/harden.mjs", "run: true"),
      /Vercel CLI hardening step must be exactly as reviewed/,
    ],
    [
      "the hardening only checked, not applied",
      mutate("tools/vercel-cli/harden.mjs\n", "tools/vercel-cli/harden.mjs || true\n"),
      /Vercel CLI hardening step must be exactly as reviewed/,
    ],
    [
      "the CLI hardened only after it is on the PATH",
      mutate(
        /( {6}- name: Harden the locked Vercel CLI\n[^\n]*\n\n)( {6}- name: Put the locked Vercel CLI on the PATH\n[^\n]*\n\n)/,
        "$2$1",
      ),
      /order must be: install the locked Vercel CLI, harden it/,
    ],
    [
      "the PATH step pointing somewhere else",
      mutate("tools/vercel-cli/node_modules/.bin", "node_modules/.bin"),
      /Vercel CLI PATH step must be exactly as reviewed|order must be: install the locked Vercel CLI/,
    ],
    [
      "the CLI used before it is installed",
      mutate(
        "      - name: Install the locked Vercel CLI",
        '      - name: Pull early\n        run: vercel pull --yes --environment="$TARGET"\n\n      - name: Install the locked Vercel CLI',
      ),
      /order must be: install the locked Vercel CLI/,
    ],
    [
      "the deploy downloading the e2e build",
      `${deploy}\n      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333\n        with:\n          name: e2e-build\n`,
      /never use an artifact or an e2e build/,
    ],
    [
      "the deploy building with the e2e flag",
      `${deploy}\n          NEXT_PUBLIC_E2E_BUILD: "1"\n`,
      /never use an artifact or an e2e build/,
    ],
    [
      "no production host passed",
      mutate(/secrets\.PRODUCTION_DB_HOST/g, "secrets.OTHER"),
      /PRODUCTION_DB_HOST must be passed/,
    ],
    [
      "the production host read as a variable",
      mutate("secrets.PRODUCTION_DB_HOST", "vars.PRODUCTION_DB_HOST"),
      /PRODUCTION_DB_HOST must be a secret/,
    ],
    [
      "the owner id read as a variable",
      mutate("secrets.PREVIEW_SEED_OWNER_ID", "vars.PREVIEW_SEED_OWNER_ID"),
      /PREVIEW_SEED_OWNER_ID must be a secret/,
    ],
    [
      "the owner id not read at all",
      mutate("secrets.PREVIEW_SEED_OWNER_ID", "secrets.OTHER"),
      /read PREVIEW_SEED_OWNER_ID as a secret/,
    ],
  ])("%s", (_name, workflow, message) => {
    expect(checkDeployWorkflow(workflow).join("\n")).toMatch(message);
  });

  it("flags a missing gate job and a missing deploy job", () => {
    expect(
      checkDeployWorkflow("on:\n  push:\n    branches:\n      - develop\nconcurrency:\n").join(
        "\n",
      ),
    ).toMatch(/gate job is missing/);
    expect(
      checkDeployWorkflow("on:\n  push:\n    branches:\n      - develop\nconcurrency:\n").join(
        "\n",
      ),
    ).toMatch(/deploy job is missing/);
  });

  it("flags secrets read before the deploy job and migrating before the target check", () => {
    const early = mutate("  gate:\n", "  other:\n    env:\n      A: ${{ secrets.X }}\n  gate:\n");
    expect(checkDeployWorkflow(early).join("\n")).toMatch(/only be read in the deploy job/);
    const reordered = mutate("npx tsx scripts/check-migration-target.ts", "echo skipped");
    expect(checkDeployWorkflow(reordered).join("\n")).toMatch(
      /check-migration-target step is missing|checked before/,
    );
  });
});

describe("checkCiWorkflow", () => {
  const mutateCi = (from: string | RegExp, to: string) => {
    const mutated = ci.replace(from, to);
    expect(mutated).not.toBe(ci);
    return mutated;
  };
  /** Replace text inside one job only. */
  const inJob = (job: string, from: string | RegExp, to: string) => {
    const body = jobText(job);
    const changed = body.replace(from, to);
    expect(changed).not.toBe(body);
    return ci.replace(body, changed);
  };
  /** A mutant that deletes one check from ONE build's section (its step to the next build's step) of the real ci.yml. */
  const inSection = (build: string, check: string): [string, string, RegExp] => {
    const job = jobText("build");
    const start = job.search(new RegExp(`^ +run: npm run ${build}\\s*$`, "m"));
    expect(start).toBeGreaterThan(0);
    const lineEnd = job.indexOf("\n", start) + 1;
    const next = job.slice(lineEnd).search(/^ +run: npm run build[\w:-]*\s*$/m);
    const end = next < 0 ? job.length : lineEnd + next;
    const section = job.slice(start, end);
    const changed = section.replace(new RegExp(`run: npm run ${check}\\n`), "run: true\n");
    expect(changed).not.toBe(section);
    return [
      `${check} deleted from the ${build} section only`,
      ci.replace(job, job.slice(0, start) + changed + job.slice(end)),
      new RegExp(`the "${build}" build section must run ${check}`),
    ];
  };
  const jobText = (name: string) => {
    const start = ci.search(new RegExp(`^  ${name}:\\s*$`, "m"));
    expect(start).toBeGreaterThan(0);
    const rest = ci.slice(start + 1);
    const next = rest.search(/^ {2}[A-Za-z0-9_-]+:\s*$/m);
    return next < 0 ? ci.slice(start) : ci.slice(start, start + 1 + next);
  };

  it("holds for the real workflow", () => {
    expect(checkCiWorkflow(ci)).toEqual([]);
    expect(MIN_CI_TIMEOUT_MINUTES).toBeGreaterThan(0);
  });

  it.each([
    [
      "repository-token package access is added",
      mutateCi(
        "permissions:\n  contents: read\n",
        "permissions:\n  contents: read\n  packages: read\n",
      ),
      /must not grant the repository token package access/,
    ],
    [
      "a same-repo PR exception in an install job",
      inJob(
        "mode",
        /^    if: .+$/m,
        "    if: github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository",
      ),
      /mode job must run only on develop pull requests/,
    ],
    [
      "an empty install credential binding returns",
      inJob(
        "unit",
        "      - name: Install\n        run:",
        "      - name: Install\n        env:\n          NODE_AUTH_TOKEN: ''\n        run:",
      ),
      /unit's root install must be exactly the reviewed anonymous npm ci step/,
    ],
    [
      "a privileged PR trigger",
      mutateCi("on:\n", "on:\n  pull_request_target:\n"),
      /must not use privileged/,
    ],
    [
      "a privileged workflow handoff",
      mutateCi("on:\n", "on:\n  workflow_run:\n"),
      /must not use privileged/,
    ],
    [
      "the scan gets blanket token permissions",
      inJob("scan", "    permissions:", "    permissions: read-all"),
      /blanket repository token permissions/,
    ],
    [
      "a package reference in public scans",
      inJob("scan", "GITHUB_TOKEN: ", "NODE_AUTH_TOKEN: "),
      /scan must run without private installs/,
    ],
    [
      "a public cache restored in the summary",
      inJob("ci", "    steps:", "    steps:\n      - uses: actions/cache@v4"),
      /ci must run without private installs/,
    ],
    [
      "the summary passing a pull request into any base",
      inJob("ci", /^ *pull_request\) \[.*$/m, "            pull_request) ;;"),
      /only a push or a pull request into develop/,
    ],
    [
      "private packages saved in an npm cache",
      inJob("build", "package-manager-cache: false", "cache: npm"),
      /must disable the npm cache/,
    ],
    [
      "dependency scripts receive the package token",
      inJob(
        "unit",
        "      - name: Run install scripts without package credential\n        run:",
        "      - name: Run install scripts without package credential\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.REVIEWED_PACKAGE_READ }}\n        run:",
      ),
      /unit's dependency lifecycle scripts must run once without package credentials|must not reference any package credential/,
    ],
    [
      "an install job that no longer requires a protected ref",
      inJob("checks", " && github.ref_protected", ""),
      /checks job must run only on develop pull requests/,
    ],
    [
      "the retired repository secret returns on a root install",
      inJob(
        "mode",
        "      - name: Install\n        run:",
        "      - name: Install\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGES_TOKEN }}\n        run:",
      ),
      /retired repository package secret|must not reference any package credential/,
    ],
    [
      "the package token returns on a root install",
      inJob(
        "unit",
        "      - name: Install\n        run:",
        "      - name: Install\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.REVIEWED_PACKAGE_READ }}\n        run:",
      ),
      /must not reference any package credential|exactly the reviewed anonymous npm ci step/,
    ],
    [
      "an environment on the PR-reachable scan",
      inJob("scan", "    permissions:", "    environment: reviewed-package-ci\n    permissions:"),
      /scan must run without private installs, cache or environment access/,
    ],
    [
      "an explicit permission block adds package read",
      inJob("mode", "      contents: read\n", "      contents: read\n      packages: read\n"),
      /mode's explicit permissions must not grant package access/,
    ],
    ["the summary job renamed", mutateCi(/^ {2}ci:/m, "  summary:"), /ci job is missing/],
    [
      "an extra job nobody summarises",
      `${ci.replace(/\n {2}deploy:[\s\S]*$/, "")}\n  lint:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps: []\n\n${ci.slice(ci.indexOf("  deploy:"))}`,
      /unknown job lint/,
    ],
    ["no ready_for_review", mutateCi(", ready_for_review", ""), /ready_for_review/],
    [
      "a develop push that cancels a deploy",
      mutateCi(
        "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
        "cancel-in-progress: true",
      ),
      /may be cancelled/,
    ],
    [
      "a job without a timeout",
      inJob("unit", /^ {4}timeout-minutes:.*\n/m, ""),
      /unit job needs a timeout/,
    ],
    [
      "a tiny e2e timeout",
      inJob("e2e", /timeout-minutes: \d+/, "timeout-minutes: 3"),
      /e2e job's timeout-minutes must leave room/,
    ],
    [
      "a job reading a secret",
      inJob(
        "unit",
        "      - name: Test with coverage\n",
        "      - name: Test with coverage\n        env:\n          X: ${{ secrets.VERCEL_TOKEN }}\n",
      ),
      /unit job must read no secret/,
    ],
    [
      "continue-on-error on a gate",
      inJob(
        "checks",
        "      - name: Lint\n",
        "      - name: Lint\n        continue-on-error: true\n",
      ),
      /checks job must not use continue-on-error/,
    ],
    [
      "no mode step",
      inJob("mode", "scripts/ci-mode.ts", "scripts/other.ts"),
      /mode step is missing/,
    ],
    [
      "the mode not published",
      inJob("mode", /\s+mode: \$\{\{ steps\.mode\.outputs\.mode \}\}/, ""),
      /must output the mode/,
    ],
    [
      "checks waiting for the mode",
      inJob("checks", "    needs: scan", "    needs: mode"),
      /checks job must wait for the scan job only/,
    ],
    [
      "public scans skipped outside full mode",
      inJob("scan", "  scan:\n", "  scan:\n    if: needs.mode.outputs.mode == 'full'\n"),
      /scan job must run in every mode/,
    ],
    [
      "gitleaks removed",
      inJob("scan", /      - uses: gitleaks[^\n]*\n {8}env:\n {10}GITHUB_TOKEN[^\n]*\n\n/, ""),
      /gitleaks\) must run inside the scan job/,
    ],
    [
      "a shallow checkout for gitleaks",
      inJob("scan", /\n {8}with:\n {10}fetch-depth: 0[^\n]*/, ""),
      /full history/,
    ],
    ["the audit gate removed", inJob("checks", "npm run check:audit", "true"), /dependency audit/],
    [
      "the locked Vercel CLI install dropped from the checks job",
      inJob("checks", "npm ci --prefix tools/vercel-cli --ignore-scripts", "true"),
      /locked Vercel CLI install check is missing/,
    ],
    [
      "the locked Vercel CLI not hardened in the checks job",
      inJob("checks", "node tools/vercel-cli/harden.mjs", "true"),
      /locked Vercel CLI hardening check is missing/,
    ],
    [
      "the locked Vercel CLI never run",
      inJob("checks", "tools/vercel-cli/node_modules/.bin/vercel --version", "true"),
      /locked Vercel CLI version check is missing/,
    ],
    [
      "lint dropped",
      inJob("checks", "        run: npm run lint\n", "        run: true\n"),
      /lint check is missing/,
    ],
    [
      "actionlint dropped",
      inJob("scan", '"$RUNNER_TEMP/actionlint" -color', "true"),
      /actionlint check is missing/,
    ],
    [
      "unit not waiting for the mode",
      inJob("unit", "    needs: mode\n", ""),
      /unit job must need the mode/,
    ],
    [
      "unit running in every mode",
      inJob("unit", " && needs.mode.outputs.mode == 'full'", ""),
      /unit job must run only in full mode/,
    ],
    [
      "e2e running in every mode",
      inJob("e2e", " && needs.mode.outputs.mode == 'full'", ""),
      /e2e job must run only in full mode/,
    ],
    [
      "e2e-build running in every mode",
      inJob("e2e-build", " && needs.mode.outputs.mode == 'full'", ""),
      /e2e-build job must run only in full mode/,
    ],
    [
      "coverage dropped",
      inJob("unit", "npm run test:coverage", "true"),
      /unit job must run the coverage tests/,
    ],
    [
      "the webpack build dropped",
      inJob("build", "npm run build:webpack", "true"),
      /build job must run the webpack build/,
    ],
    // Every check of every Production build, deleted from THAT build's section only (16 mutants): no other build's check may stand in.
    ...(
      [
        ["build:production", "build:production-feedback"],
        ["build:webpack", "build:production-feedback:webpack"],
      ] as const
    ).flatMap(([plain, flaggedBuild]) => [
      ...[
        "check:no-e2e-in-build",
        "check:no-capture-in-build",
        "check:no-feedback-in-build",
        "check:client-bundle",
      ].map((check) => inSection(plain, check)),
      ...[
        "check:production-feedback-in-build",
        "check:no-capture-in-build",
        "check:no-e2e-in-build",
        "check:client-bundle",
      ].map((check) => inSection(flaggedBuild, check)),
    ]),
    [
      "the flagged Production build dropped",
      inJob("build", "npm run build:production-feedback\n", "true\n"),
      /build job must run exactly these builds, in order/,
    ],
    [
      "the flagged webpack Production build dropped",
      inJob("build", "npm run build:production-feedback:webpack\n", "true\n"),
      /build job must run exactly these builds, in order/,
    ],
    [
      "the positive feedback check dropped from the flagged builds",
      inJob("build", /npm run check:production-feedback-in-build\n/g, "true\n"),
      /"build:production-feedback" build section must run check:production-feedback-in-build/,
    ],
    [
      "the flagged build made with the e2e flag",
      inJob(
        "build",
        "        run: npm run build:production-feedback\n",
        "        env:\n          NEXT_PUBLIC_E2E_BUILD: '1'\n        run: npm run build:production-feedback\n",
      ),
      /build job must build exactly like production/,
    ],
    [
      "the production build made with the e2e flag",
      inJob(
        "build",
        "      - name: Build\n        run: npm run build:production\n",
        "      - name: Build\n        env:\n          NEXT_PUBLIC_E2E_BUILD: '1'\n        run: npm run build:production\n",
      ),
      /build job must build exactly like production/,
    ],
    [
      "the production-mode build replaced by a plain build",
      inJob("build", "npm run build:production\n", "npm run build\n"),
      /build job must run exactly these builds, in order/,
    ],
    [
      "the screenshot capture check dropped",
      inJob("build", /npm run check:no-capture-in-build\n/g, "true\n"),
      /"build:production" build section must run check:no-capture-in-build/,
    ],
    [
      "the Production feedback exclusion check dropped",
      inJob("build", /npm run check:no-feedback-in-build\n/g, "true\n"),
      /"build:production" build section must run check:no-feedback-in-build/,
    ],
    [
      "the Production feedback exclusion check dropped everywhere",
      inJob(
        "build",
        /npm run check:no-feedback-in-build( -- \.vercel\/output \.next)?\n/g,
        "true\n",
      ),
      /"build:webpack" build section must run check:no-feedback-in-build/,
    ],
    [
      "the build job no longer makes the Preview output",
      inJob("build", "npm run build:preview-output", "true"),
      /build job must make the Preview output offline/,
    ],
    [
      "the build job never checks the Preview output for e2e-only modules",
      inJob(
        "build",
        "      - name: The Preview output carries no e2e-only module\n        run: npm run check:no-e2e-in-build\n",
        "",
      ),
      /build job must run check:no-e2e-in-build on the Preview output/,
    ],
    [
      "the Preview e2e check moved before the Preview output is made",
      inJob(
        "build",
        "      - name: The Preview output carries no e2e-only module\n        run: npm run check:no-e2e-in-build\n",
        "",
      ).replace(
        "      - name: Install the locked Vercel CLI\n",
        "      - name: Early\n        run: npm run check:no-e2e-in-build\n      - name: Install the locked Vercel CLI\n",
      ),
      /build job must run check:no-e2e-in-build on the Preview output/,
    ],
    [
      "the build job makes the Preview output but never checks it",
      inJob("build", "npm run check:preview-feedback-in-build -- .vercel/output .next", "true"),
      /build job must make the Preview output offline/,
    ],
    [
      "the build job checks the Preview output without the server build directory",
      inJob(
        "build",
        "npm run check:preview-feedback-in-build -- .vercel/output .next",
        "npm run check:preview-feedback-in-build -- .vercel/output",
      ),
      /build job must make the Preview output offline/,
    ],
    [
      "the build job making the Preview output without the locked CLI",
      inJob("build", "npm ci --prefix tools/vercel-cli --ignore-scripts", "true"),
      /build job must make the Preview output offline/,
    ],
    [
      "the production build uploading an artifact",
      inJob(
        "build",
        "      - name: Build with webpack\n",
        "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9\n        with:\n          name: x\n          path: .next\n      - name: Build with webpack\n",
      ),
      /build job must build exactly like production/,
    ],
    [
      "the e2e build not made with the flag",
      inJob("e2e-build", "npm run build:e2e", "npm run build"),
      /must run npm run build:e2e/,
    ],
    [
      "a long-lived e2e artifact",
      inJob("e2e-build", "retention-days: 1", "retention-days: 30"),
      /live one day/,
    ],
    [
      "an artifact with the build cache",
      inJob("e2e-build", "            !.next/cache\n", ""),
      /without its cache/,
    ],
    [
      "e2e not waiting for the e2e build",
      inJob("e2e", "    needs: [mode, e2e-build]", "    needs: [mode]"),
      /e2e job must need the e2e-build/,
    ],
    [
      "a third e2e project",
      inJob(
        "e2e",
        "      - project: phone\n",
        "      - project: tablet\n        browser: webkit\n      - project: phone\n",
      ),
      /exactly phone on webkit/,
    ],
    [
      "only phone",
      inJob("e2e", /\n {10}- project: desktop\n {12}browser: chromium/, ""),
      /exactly phone on webkit/,
    ],
    [
      "phone run in chromium (not a real phone)",
      inJob("e2e", /browser: webkit/, "browser: chromium"),
      /exactly phone on webkit/,
    ],
    [
      "desktop run in webkit",
      inJob("e2e", /browser: chromium/, "browser: webkit"),
      /exactly phone on webkit/,
    ],
    [
      "an e2e job installing the wrong browser",
      inJob("e2e", 'npx playwright install "$BROWSER"', "npx playwright install chromium"),
      /install its own browser/,
    ],
    [
      "the Playwright dependency retry dropped",
      inJob("e2e", "for attempt in 1 2", "for attempt in 1"),
      /dependency install needs one bounded timeout retry/,
    ],
    [
      "the Playwright dependency timeout dropped",
      inJob(
        "e2e",
        "timeout --kill-after=30s 5m npx playwright install-deps",
        "npx playwright install-deps",
      ),
      /dependency install needs one bounded timeout retry/,
    ],
    [
      "the Ubuntu primary archive step is removed",
      inJob(
        "e2e",
        "https://archive.ubuntu.com/ubuntu/",
        "http://us-east-2.ec2.archive.ubuntu.com/ubuntu/",
      ),
      /prefer Ubuntu's primary signed archive/,
    ],
    [
      "the Ubuntu security endpoint is removed",
      inJob("e2e", " 'https://security.ubuntu.com/ubuntu/'", ""),
      /prefer Ubuntu's primary signed archive/,
    ],
    [
      "the Ubuntu security endpoint is given equal priority",
      inJob("e2e", "priority:2", "priority:1"),
      /prefer Ubuntu's primary signed archive/,
    ],
    [
      "the Ubuntu primary archive is trusted without signature checks",
      inJob(
        "e2e",
        "grep -Ex 'https://archive\\.ubuntu\\.com/ubuntu/[[:space:]]+priority:1' /etc/apt/apt-mirrors.txt",
        "echo 'deb [trusted=yes] https://archive.ubuntu.com/ubuntu noble main'",
      ),
      /prefer Ubuntu's primary signed archive/,
    ],
    [
      "a cache shared by both browsers",
      inJob("e2e", "-${{ matrix.browser }}-", "-"),
      /cache key must include the browser/,
    ],
    [
      "a cache shared across Ubuntu image versions",
      inJob("e2e", "-${{ steps.playwright.outputs.image }}", ""),
      /cache key must include the runner image/,
    ],
    [
      "the image named only in a comment on the key line",
      inJob(
        "e2e",
        "-${{ steps.playwright.outputs.image }}-${{ matrix.browser }}-${{ steps.playwright.outputs.version }}",
        "-${{ matrix.browser }}-${{ steps.playwright.outputs.version }} # steps.playwright.outputs.image",
      ),
      /cache key must include the runner image/,
    ],
    [
      "the image echoed in a different step",
      inJob("e2e", /(          echo "image=\$\{ImageOS:\?\}" >> "\$GITHUB_OUTPUT"\n)/, "").replace(
        "      - name: Cache Playwright browsers",
        '      - name: Elsewhere\n        run: echo "image=${ImageOS:?}" >> "$GITHUB_OUTPUT"\n\n      - name: Cache Playwright browsers',
      ),
      /cache key must include the runner image/,
    ],
    [
      "an image output that is never written",
      inJob("e2e", /echo "image=\$\{ImageOS:\?\}" >> "\$GITHUB_OUTPUT"\n/, ""),
      /cache key must include the runner image/,
    ],
    [
      "fail-fast",
      inJob("e2e", "fail-fast: false", "fail-fast: true"),
      /must not cancel one project/,
    ],
    [
      "serialised projects",
      inJob("e2e", "      fail-fast: false\n", "      fail-fast: false\n      max-parallel: 1\n"),
      /at the same time/,
    ],
    ["e2e rebuilding", inJob("e2e", 'E2E_PREBUILT: "1"', 'E2E_PREBUILT: "0"'), /E2E_PREBUILT/],
    [
      "feedback design evidence is not preserved",
      inJob(
        "e2e",
        "FEEDBACK_DESIGN_SHOTS: test-results/feedback-design",
        "FEEDBACK_DESIGN_SHOTS: ''",
      ),
      /preserve the feedback design matrix/,
    ],
    [
      "e2e without the download",
      inJob("e2e", "name: e2e-build\n          path: .next", "name: other\n          path: .next"),
      /download the e2e build/,
    ],
    [
      "both projects in one command",
      inJob("e2e", '--project="$E2E_PROJECT"', "--project=phone"),
      /for its own project/,
    ],
    [
      "sharded e2e",
      inJob("e2e", '--project="$E2E_PROJECT"', '--project="$E2E_PROJECT" --shard=1/2'),
      /whole, on one worker/,
    ],
    [
      "the summary missing a job",
      mutateCi(
        "needs: [mode, scan, checks, unit, build, e2e-build, e2e, bridge]",
        "needs: [mode, scan, checks, unit, build, e2e-build, bridge]",
      ),
      /ci job must need e2e$/m,
    ],
    [
      "the summary ignoring the bridge",
      mutateCi(
        "needs: [mode, scan, checks, unit, build, e2e-build, e2e, bridge]",
        "needs: [mode, scan, checks, unit, build, e2e-build, e2e]",
      ),
      /ci job must need bridge/,
    ],
    [
      "the summary passing any PR base",
      inJob("ci", '"$GITHUB_BASE_REF" = main', '"$GITHUB_BASE_REF" != ""'),
      /only into main with a successful bridge/,
    ],
    [
      "the bridge running for forks or other bases",
      inJob("bridge", /^ {4}if: .+$/m, "    if: github.event_name == 'pull_request'"),
      /same-repository pull requests into main/,
    ],
    [
      "the bridge gaining write access",
      inJob("bridge", "      contents: read\n", "      contents: write\n"),
      /permissions must be exactly read-only/,
    ],
    [
      "the bridge using an environment",
      inJob("bridge", "    steps:", "    environment: reviewed-package-ci\n    steps:"),
      /no environment, cache, install, artifact or secret/,
    ],
    [
      "the bridge installing packages",
      inJob(
        "bridge",
        "run: node scripts/ci-tree-bridge.mjs",
        "run: npm ci && node scripts/ci-tree-bridge.mjs",
      ),
      /no environment, cache, install/,
    ],
    [
      "the bridge running the pull request's own helper",
      inJob("bridge", "          ref: refs/heads/develop\n", ""),
      /check out develop/,
    ],
    ["the summary skippable", inJob("ci", "    if: always()\n", ""), /must always run/],
    [
      "the summary missing the quick branch",
      inJob("ci", "quick) fail", "quik) fail"),
      /must handle quick/,
    ],
    [
      "the summary needing the deploy",
      mutateCi(
        "needs: [mode, scan, checks, unit, build, e2e-build, e2e, bridge]",
        "needs: [mode, scan, checks, unit, build, e2e-build, e2e, bridge, deploy]",
      ),
      /only the jobs it summarises/,
    ],
    [
      "the deploy not needing ci",
      inJob("deploy", "    needs: ci\n", ""),
      /deploy job must need ci/,
    ],
    [
      "the deploy also needing a heavy job",
      inJob("deploy", "    needs: ci\n", "    needs: [ci, e2e]\n"),
      /need ci, and only ci/,
    ],
    [
      "the deploy running on pull requests",
      inJob("deploy", /&& github\.event_name == 'push' /, ""),
      /only for a push to develop/,
    ],
    [
      "the deploy running on any branch",
      inJob("deploy", / && github\.ref == 'refs\/heads\/develop'/, ""),
      /only for a push to develop/,
    ],
    [
      "the OLD condition (no status function: skipped because the bridge job is skipped)",
      inJob(
        "deploy",
        /if: \$\{\{.*\}\}/,
        "if: github.event_name == 'push' && github.ref == 'refs/heads/develop'",
      ),
      /needs a status function/,
    ],
    [
      "no status function but ci's result",
      inJob("deploy", /!cancelled\(\) && /, ""),
      /needs a status function/,
    ],
    [
      "a status function but not ci's result (would deploy a red ci)",
      inJob("deploy", /needs\.ci\.result == 'success' && /, ""),
      /gated on ci's own result/,
    ],
    [
      "deploying when ci FAILED",
      inJob("deploy", /needs\.ci\.result == 'success'/, "needs.ci.result == 'failure'"),
      /gated on ci's own result/,
    ],
    [
      "failure() instead of the guard",
      inJob("deploy", /!cancelled\(\)/, "failure()"),
      /needs a status function|may hold only/,
    ],
    ["an || that lets anything deploy", inJob("deploy", /\}\}/, "|| true }}"), /must not use \|\|/],
    [
      "an extra term",
      inJob("deploy", /!cancelled\(\) && /, "!cancelled() && github.actor != 'x' && "),
      /may hold only/,
    ],
    [
      "the deploy calling something else",
      inJob("deploy", "./.github/workflows/deploy-vercel.yml", "./.github/workflows/other.yml"),
      /call the deploy workflow/,
    ],
    [
      "the deploy getting no secrets",
      inJob("deploy", "    secrets: inherit\n", ""),
      /pass its secrets/,
    ],
    [
      "secrets inherited elsewhere",
      inJob("unit", "    timeout-minutes", "    secrets: inherit\n    timeout-minutes"),
      /unit job must not inherit/,
    ],
    [
      "manual dispatch of ci.yml",
      mutateCi("on:\n", "on:\n  workflow_dispatch:\n"),
      /must not be dispatchable/,
    ],
  ])("fails with %s", (_name, workflow, message) => {
    expect(checkCiWorkflow(workflow).join("\n")).toMatch(message);
  });

  const INSTALL_JOBS = ["mode", "checks", "unit", "build", "e2e-build", "e2e"] as const;
  const PR_JOBS = ["mode", "bridge", "scan", "checks", "unit", "build", "e2e-build", "e2e", "ci"];
  const inSteps = (job: string, line: string) =>
    inJob(job, "    steps:\n", `    steps:\n      - run: ${line}\n`);
  const inHead = (job: string, lines: string) => inJob(job, `  ${job}:\n`, `  ${job}:\n${lines}`);
  const secret = /no pull request job may reach a secret other than GITHUB_TOKEN/;

  // #455: every way a job a pull request can reach could gain something to steal or a way to change something.
  describe.each(PR_JOBS)("#455: the PR-reachable %s job may not gain", (job) => {
    it.each<[string, () => string, RegExp]>([
      ["a secret", () => inSteps(job, "echo ${{ secrets.VERCEL_TOKEN }}"), secret],
      ["a bracket-form secret", () => inSteps(job, "echo ${{ secrets['VERCEL_TOKEN'] }}"), secret],
      ["a bracket-form GITHUB_TOKEN", () => inSteps(job, "echo ${{ secrets['X'] }}"), secret],
      ["every secret", () => inSteps(job, "echo '${{ toJSON(secrets) }}'"), secret],
      [
        "a secret in a step name",
        () => inSteps(job, "true\n        name: ${{ secrets.X }}"),
        secret,
      ],
      ["a secret in another case", () => inSteps(job, "echo ${{ SECRETS.X }}"), secret],
      ["inherited secrets", () => inHead(job, "    secrets: inherit\n"), secret],
      [
        "an environment",
        () => inHead(job, "    environment: preview\n"),
        /must not use any environment/,
      ],
      [
        "an environment in flow style",
        () => inHead(job, "    env: { a: b }\n    'environment': { name: preview }\n"),
        /must not use any environment/,
      ],
      [
        "a write permission",
        () => inHead(job, "    permissions:\n      contents: write\n"),
        /must not grant any write permission/,
      ],
      [
        "a flow-style write permission",
        () => inHead(job, "    permissions: { id-token: write }\n"),
        /must not grant any write permission/,
      ],
      [
        "a called workflow",
        () => inHead(job, "    uses: ./.github/workflows/deploy-vercel.yml\n"),
        /only the deploy job may call a reusable workflow/,
      ],
      [
        "a local action",
        () => inJob(job, "    steps:\n", "    steps:\n      - uses: ./.github/actions/x\n"),
        /only the deploy job may call a reusable workflow or a local action/,
      ],
      ...[
        "vercel deploy --prod",
        "vercel",
        "vercel --prod",
        "tools/vercel-cli/node_modules/.bin/vercel --prod",
        "tools/vercel-cli/node_modules/.bin/vercel",
        "npx vercel",
        "npx --yes vercel@latest --prod",
        "tools/vercel-cli/node_modules/.bin/vercel --version && vercel --prod",
        "node --test tools/vercel-cli/compatibility.test.mjs && vercel --prod",
        "node tools/vercel-cli/harden.mjs && vercel --prod",
      ].map((command): [string, () => string, RegExp] => [
        `the command "${command}"`,
        () => inSteps(job, command),
        /may deploy or talk to Vercel/,
      ]),
      [
        "a Vercel command inside a run block",
        () => inSteps(job, "|\n          name: x; vercel --prod"),
        /may deploy or talk to Vercel/,
      ],
      ...[
        `amondnet/vercel-action@${"a".repeat(40)}`,
        `peaceiris/actions-gh-pages@${"a".repeat(40)}`,
        `actions/deploy-pages@${"a".repeat(40)}`,
        "docker://alpine:3",
      ].map((action): [string, () => string, RegExp] => [
        `the action ${action.split("@")[0]}`,
        () => inJob(job, "    steps:\n", `    steps:\n      - uses: ${action}\n`),
        /may use only these actions/,
      ]),
    ])("%s", (_name, mutant, message) => {
      expect(checkCiWorkflow(mutant()).join("\n")).toMatch(message);
    });
  });

  it.each([
    [
      "after include",
      "            browser: chromium\n",
      "$&        exclude: [{ browser: webkit }]\n",
    ],
    ["before include", "        include:\n", "        exclude:\n          - project: phone\n$&"],
  ])("#455: rejects an e2e matrix exclude %s", (_name, at, to) => {
    expect(checkCiWorkflow(inJob("e2e", at, to)).join("\n")).toMatch(
      /must not exclude any project/,
    );
  });

  it.each(INSTALL_JOBS)("#455: the %s job cannot stop running on develop pull requests", (job) => {
    for (const mutant of [
      inJob(job, /^    if: .+\n/m, ""),
      inJob(job, "github.base_ref == 'develop'", "github.base_ref == 'nothing'"),
      inJob(job, /^    if: .+$/m, "    if: github.event_name == 'push'"),
    ]) {
      expect(checkCiWorkflow(mutant).join("\n")).toContain("on develop pull requests");
    }
  });

  it.each(["mode", "bridge", "scan", "checks", "unit", "build", "e2e-build", "e2e", "ci"])(
    "#455: no step of the %s job may be skipped on pull requests",
    (job) => {
      const skip = "if: github.event_name == 'push'";
      for (const mutant of [
        inJob(job, "    steps:\n", `    steps:\n      - ${skip}\n        run: true\n`),
        inJob(
          job,
          "    steps:\n",
          `    steps:\n      - name: x\n        ${skip}\n        run: true\n`,
        ),
      ]) {
        expect(checkCiWorkflow(mutant).join("\n")).toContain(
          `no step in the ${job} job may be skipped`,
        );
      }
    },
  );

  it.each([
    [
      "a secret in a workflow-level env",
      () => mutateCi("jobs:\n", "env:\n  X: ${{ secrets.X }}\njobs:\n"),
      secret,
    ],
    ["a top-level key after the jobs", () => `${ci}env:\n  X: y\n`, /nothing after the jobs/],
    [
      "a job declared inline",
      () => mutateCi("jobs:\n", "jobs:\n  extra: { runs-on: ubuntu-24.04 }\n"),
      /declared as a plain block/,
    ],
    [
      "an inline privileged trigger",
      () => mutateCi(/^on:\n/m, "on: [push, pull_request_target]\nx:\n"),
      /privileged pull_request_target/,
    ],
    [
      "a path filter that skips pull requests",
      () => mutateCi("  pull_request:\n", "  pull_request:\n    paths: [docs/**]\n"),
      /triggers must be exactly/,
    ],
    [
      "pull requests into develop no longer triggering",
      () => mutateCi("      - develop\n", ""),
      /triggers must be exactly/,
    ],
    [
      "workflow-level write access",
      () => mutateCi("permissions:\n  contents: read\n", "permissions:\n  contents: write\n"),
      /workflow permissions must be exactly contents: read/,
    ],
    [
      "no workflow-level permissions (the repository default)",
      () => mutateCi("permissions:\n  contents: read\n", ""),
      /workflow permissions must be exactly contents: read/,
    ],
    [
      "a checkout that keeps the token",
      () => inJob("unit", "persist-credentials: false", "persist-credentials: true"),
      /every checkout must set persist-credentials: false/,
    ],
    [
      "a reused mode that skips the heavy jobs",
      () => inJob("ci", "            quick)", "            reused) ;;\n            quick)"),
      /no reused mode/,
    ],
    [
      "a summary fed made-up job results",
      () => inJob("ci", "NEEDS: ${{ toJSON(needs) }}", "NEEDS: '{}'"),
      /must read the real job results/,
    ],
    [
      "a summary fed a made-up mode",
      () => inJob("ci", "MODE: ${{ needs.mode.outputs.mode }}", "MODE: full"),
      /must read the real job results/,
    ],
  ])("#455: rejects %s", (_name, mutant, message) => {
    expect(checkCiWorkflow(mutant()).join("\n")).toMatch(message);
  });

  it("is not fooled by comments that mention what a rule bans", () => {
    expect(
      checkCiWorkflow(
        inJob(
          "build",
          "      - name: Build\n",
          "      # NEXT_PUBLIC_E2E_BUILD and secrets.VERCEL_TOKEN are not used here\n      - name: Build\n",
        ),
      ),
    ).toEqual([]);
  });

  it("accepts always() in place of !cancelled(), as long as ci's own result is checked", () => {
    expect(checkCiWorkflow(inJob("deploy", /!cancelled\(\)/, "always()"))).toEqual([]);
  });

  it("a job downstream of a skippable job needs a status function: ci has one, a plain downstream job does not", () => {
    const extra = ci.replace(
      "  deploy:",
      "  notify:\n    needs: ci\n    runs-on: ubuntu-24.04\n    timeout-minutes: 5\n    steps: []\n\n  deploy:",
    );
    const problems = checkCiWorkflow(extra).join("\n");
    expect(problems).toMatch(/unknown job notify/);
    // the summary job itself must keep its always()
    expect(checkCiWorkflow(inJob("ci", "    if: always()\n", "")).join("\n")).toMatch(
      /ci job runs after a job that can be skipped, so its if needs a status function/,
    );
  });

  it("flags a missing deploy job", () => {
    expect(checkCiWorkflow(ci.slice(0, ci.indexOf("  deploy:"))).join("\n")).toMatch(
      /deploy job is missing/,
    );
  });
});

describe("the ci summary script, run for real", () => {
  const script = stepScript(ciJob(ci, "ci") ?? "", "Every job must have succeeded");
  type Result = "success" | "failure" | "cancelled" | "skipped";
  const jobs = ["mode", "scan", "checks", "unit", "build", "e2e-build", "e2e"] as const;
  const needs = (results: Partial<Record<(typeof jobs)[number] | "bridge", Result>>) =>
    Object.fromEntries(
      [...jobs, "bridge" as const].map((job) => [
        job,
        { result: results[job] ?? (job === "bridge" ? "skipped" : "success") },
      ]),
    );
  /** Runs the real step in bash with the same env GitHub gives it; returns the exit code. */
  function run(
    mode: string,
    results: Partial<Record<(typeof jobs)[number] | "bridge", Result>>,
    event = "push",
    baseRef = "",
  ): number {
    try {
      execFileSync("bash", ["-e", "-c", script], {
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: event,
          GITHUB_BASE_REF: baseRef,
          NEEDS: JSON.stringify(needs(results)),
          MODE: mode,
        } as NodeJS.ProcessEnv,
        stdio: "pipe",
      });
      return 0;
    } catch (error) {
      return (error as { status?: number }).status ?? 99;
    }
  }
  const skippedHeavy = {
    unit: "skipped",
    build: "skipped",
    "e2e-build": "skipped",
    e2e: "skipped",
  } as const;

  it("extracts a real script", () => {
    expect(script).toContain("jq");
    expect(script.split("\n").length).toBeGreaterThan(8);
  });

  it.each(["pull_request_target", "workflow_run", "workflow_dispatch", ""])(
    "rejects %s even if every result looks green",
    (event) => {
      expect(run("full", {}, event, "develop")).not.toBe(0);
    },
  );

  describe("pull requests into develop (#455)", () => {
    const pr = (mode: string, results: Parameters<typeof run>[1] = {}, base = "develop") =>
      run(mode, results, "pull_request", base);

    it("passes only when scan, mode, checks and every heavy job succeeded in full mode", () => {
      expect(pr("full")).toBe(0);
      for (const job of jobs)
        for (const bad of ["failure", "cancelled", "skipped"] as const)
          expect(pr("full", { [job]: bad }), `${job} ${bad}`).not.toBe(0);
    });

    it("stays red for a draft, and for any mode but full, with the heavy jobs skipped", () => {
      for (const mode of ["quick", "reused", "", "everything"])
        expect(pr(mode, skippedHeavy), mode).not.toBe(0);
    });

    it("is red for any other base, and a main pull request cannot pass without the bridge", () => {
      for (const base of ["main", "release/v1", ""]) expect(pr("full", {}, base), base).not.toBe(0);
    });
  });

  describe("pull requests into main (the tree bridge)", () => {
    const pr = (results: Parameters<typeof run>[1], base = "main", event = "pull_request") =>
      run("", { mode: "skipped", checks: "skipped", ...skippedHeavy, ...results }, event, base);
    it("passes only with a successful bridge and scan, whatever the skipped private jobs say", () => {
      expect(pr({ bridge: "success" })).toBe(0);
      for (const bad of ["failure", "cancelled", "skipped"] as const)
        expect(pr({ bridge: bad }), `bridge ${bad}`).not.toBe(0);
      expect(pr({ bridge: "success", scan: "failure" })).not.toBe(0);
    });
    it("is red for any other base or event, even with a successful bridge", () => {
      // develop is validated by its own jobs, which were skipped here: the bridge proves nothing for it.
      for (const base of ["develop", "release/v1", ""])
        expect(pr({ bridge: "success" }, base), base).not.toBe(0);
      for (const event of ["push", "pull_request_target", "workflow_run", "workflow_dispatch"])
        expect(pr({ bridge: "success" }, "main", event), event).not.toBe(0);
    });
  });

  it("full: passes only when every job succeeded", () => {
    expect(run("full", {})).toBe(0);
    for (const job of jobs) {
      for (const bad of ["failure", "cancelled", "skipped"] as const) {
        expect(run("full", { [job]: bad }), `${job} ${bad}`).not.toBe(0);
      }
    }
  });

  it("full: a missing job result is a failure", () => {
    const partial = { ...needs({}), e2e: undefined };
    const status = (() => {
      try {
        execFileSync("bash", ["-e", "-c", script], {
          env: {
            ...process.env,
            GITHUB_EVENT_NAME: "push",
            NEEDS: JSON.stringify(partial),
            MODE: "full",
          } as NodeJS.ProcessEnv,
          stdio: "pipe",
        });
        return 0;
      } catch (error) {
        return (error as { status?: number }).status ?? 99;
      }
    })();
    expect(status).not.toBe(0);
  });

  it("a push is never green with the heavy jobs skipped, whatever the mode says (no reuse)", () => {
    expect(run("reused", skippedHeavy)).not.toBe(0);
    expect(run("reused", {})).not.toBe(0);
    expect(run("full", skippedHeavy)).not.toBe(0);
  });

  it("quick (a draft): always red, even when every job that ran succeeded", () => {
    expect(run("quick", skippedHeavy)).not.toBe(0);
    expect(run("quick", {})).not.toBe(0);
  });

  it("an unknown or empty mode is red", () => {
    expect(run("", {})).not.toBe(0);
    expect(run("everything", {})).not.toBe(0);
  });

  it("a failed mode job is red whatever the mode output says", () => {
    expect(run("full", { mode: "failure" })).not.toBe(0);
    expect(run("full", { mode: "cancelled" })).not.toBe(0);
  });
});
describe("dependabotProblems (#225)", () => {
  const config = readFileSync(join(process.cwd(), ".github", "dependabot.yml"), "utf8");

  it("the real config opens every update against develop", () => {
    expect(dependabotProblems(config)).toEqual([]);
    expect(config.match(/^ {2}- package-ecosystem:/gm)).toHaveLength(2);
  });

  it.each([
    ["target-branch removed (it would default to main)", /^ {4}target-branch: develop\n/m, ""],
    ["pointed at main", /target-branch: develop/, "target-branch: main"],
    ["set twice", /^( {4}target-branch: develop\n)/m, "$1$1"],
  ])("flags an entry with %s", (_name, from, to) => {
    const mutated = config.replace(from, to);
    expect(mutated).not.toBe(config);
    const problems = dependabotProblems(mutated);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^entry 1 \(npm\): target-branch must be set exactly once, to develop$/,
    );
  });

  it("flags the github-actions entry too, and an extra entry added without it", () => {
    const noActions = config.replace(
      /(github-actions\n {4}directory: \/\n) {4}target-branch: develop\n/,
      "$1",
    );
    expect(noActions).not.toBe(config);
    expect(dependabotProblems(noActions)).toEqual([
      "entry 2 (github-actions): target-branch must be set exactly once, to develop",
    ]);
    const extra = `${config}  - package-ecosystem: npm\n    directory: /tools/vercel-cli\n    schedule:\n      interval: weekly\n`;
    expect(dependabotProblems(extra)).toEqual([
      "entry 3 (npm): target-branch must be set exactly once, to develop",
    ]);
  });

  it("reports a file with no update entries", () => {
    expect(dependabotProblems("version: 2\n")).toEqual(["no update entries found"]);
  });
});

describe("checkVercelCliLock", () => {
  const dirTools = join(process.cwd(), "tools", "vercel-cli");
  const pkg = readFileSync(join(dirTools, "package.json"), "utf8");
  const lock = readFileSync(join(dirTools, "package-lock.json"), "utf8");

  it("the real lockfile pins exactly the workflow's version, with an integrity hash for every package, all from the npm registry", () => {
    expect(checkVercelCliLock(deploy, pkg, lock)).toEqual([]);
  });

  const withLock = (
    change: (lockfile: { packages: Record<string, Record<string, unknown>> }) => void,
  ) => {
    const copy = JSON.parse(lock);
    change(copy);
    return JSON.stringify(copy);
  };
  const firstTransitive = (lockfile: { packages: Record<string, Record<string, unknown>> }) =>
    Object.keys(lockfile.packages).find(
      (name) => name !== "" && name !== "node_modules/vercel",
    ) as string;

  it.each([
    [
      "a package without an integrity hash",
      pkg,
      withLock((l) => delete l.packages[firstTransitive(l)].integrity),
      /have no integrity hash/,
    ],
    [
      "a package from somewhere other than the npm registry",
      pkg,
      withLock((l) => (l.packages[firstTransitive(l)].resolved = "https://example.test/x.tgz")),
      /do not come from the npm registry/,
    ],
    [
      "a package with no resolved address",
      pkg,
      withLock((l) => delete l.packages[firstTransitive(l)].resolved),
      /do not come from the npm registry/,
    ],
    [
      "a lockfile that resolves another vercel",
      pkg,
      withLock((l) => (l.packages["node_modules/vercel"].version = "65.2.0")),
      /must resolve vercel to the version the workflow pins/,
    ],
    [
      "a package.json at another version",
      pkg.replace("64.5.0", "65.2.0"),
      lock,
      /must depend on exactly vercel at the version the workflow pins/,
    ],
    [
      "a package.json with a range",
      pkg.replace('"64.5.0"', '"^64.5.0"'),
      lock,
      /must depend on exactly vercel/,
    ],
    [
      "a package.json with another dependency",
      pkg.replace('"vercel": "64.5.0"', '"vercel": "64.5.0", "left-pad": "1.3.0"'),
      lock,
      /must depend on exactly vercel/,
    ],
    [
      "a fixed release with a range",
      pkg.replace('"vercel": "64.5.0"', '"vercel": "64.5.0", "fixed-x": "npm:semver@^6.3.2"'),
      lock,
      /must depend on exactly vercel/,
    ],
    [
      "a fixed release from outside npm",
      pkg.replace(
        '"vercel": "64.5.0"',
        '"vercel": "64.5.0", "fixed-x": "github:npm/node-semver#v6.3.2"',
      ),
      lock,
      /must depend on exactly vercel/,
    ],
    [
      "a fixed release under another name",
      pkg.replace('"vercel": "64.5.0"', '"vercel": "64.5.0", "x": "npm:semver@6.3.2"'),
      lock,
      /must depend on exactly vercel/,
    ],
    [
      "an empty lockfile",
      pkg,
      '{"lockfileVersion":3,"packages":{}}',
      /no locked dependency graph|must resolve vercel/,
    ],
    ["a lockfile that is not JSON", pkg, "not json", /not valid JSON/],
  ])("fails for %s", (_name, packageJson, lockJson, message) => {
    expect(checkVercelCliLock(deploy, packageJson, lockJson).join("\n")).toMatch(message);
  });

  it("fails when the workflow does not pin a version", () => {
    const unpinned = deploy.replace("VERCEL_CLI_VERSION: 64.5.0", "VERCEL_CLI_VERSION: latest");
    expect(checkVercelCliLock(unpinned, pkg, lock).join("\n")).toMatch(
      /does not pin VERCEL_CLI_VERSION/,
    );
  });
});
