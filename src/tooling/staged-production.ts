// The Production release stages a deployment and stops: `vercel deploy --prebuilt --prod --skip-domain` builds it without moving
// the public address, and the owner promotes it from the Vercel dashboard. This module is what CI proves around that, read-only:
//   GET /v4/aliases/{alias}?teamId=…     -> which deployment the public address serves (recorded before, unchanged after)
//   GET /v13/deployments/{id|host}?teamId=… -> the staged deployment is READY, Production, and built from this commit and tree
// It never promotes or assigns anything. It fails closed: an API error, redirect or timeout, a missing field, or a public address
// that moved is a failure. The token goes only into the Authorization header of the API calls and is never part of a message.

import { AliasError, DEPLOYMENT_ID, TEAM_ID, VERCEL_HOST, call, hostOf } from "./alias-api";

const API = "https://api.vercel.com";
const FULL_SHA = /^[0-9a-f]{40}$/;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/;
const TIMEOUT_MS = 15_000;
/** Vercel moves a public address a few seconds after READY, so "unchanged" is watched for about a minute, not read once. */
const DEFAULT_ATTEMPTS = 12;
const DEFAULT_DELAY_MS = 5000;

export type Access = { alias: string; teamId: string | undefined; token: string | undefined };
export type Live = { id: string; releaseSha: string };
export type Waiting = {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

type Deployment = {
  id?: unknown;
  url?: unknown;
  readyState?: unknown;
  readySubstate?: unknown;
  target?: unknown;
  meta?: { releaseSha?: unknown; releaseTree?: unknown; githubCommitSha?: unknown } | null;
} | null;

const field = (value: unknown): string => (typeof value === "string" ? value : "");
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** No redirects (the token must not travel, and a redirected answer is not Vercel's) and no unbounded wait. */
function guarded(fetcher: typeof fetch): typeof fetch {
  return ((url: string, init?: RequestInit) =>
    fetcher(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })) as typeof fetch;
}

function api(access: Access, fetcher: typeof fetch) {
  const alias = hostOf(access.alias);
  const token = access.token?.trim() ?? "";
  const teamId = access.teamId?.trim() ?? "";
  if (!HOSTNAME.test(alias)) throw new AliasError("the Production alias is not a host name");
  if (!TEAM_ID.test(teamId)) throw new AliasError("VERCEL_ORG_ID is not a team id (team_…)");
  if (token === "") throw new AliasError("VERCEL_TOKEN is empty");
  const get = (step: string, path: string) =>
    call(guarded(fetcher), step, `${API}${path}?teamId=${encodeURIComponent(teamId)}`, token, {
      method: "GET",
    });
  return {
    alias,
    async liveId(): Promise<string> {
      const found = (await get("look up the alias", `/v4/aliases/${alias}`)) as {
        alias?: unknown;
        deploymentId?: unknown;
      } | null;
      if (hostOf(field(found?.alias)) !== alias)
        throw new AliasError("alias API (look up the alias): it answered for a different alias");
      const id = field(found?.deploymentId);
      if (!DEPLOYMENT_ID.test(id))
        throw new AliasError("alias API (look up the alias): no deployment id in the answer");
      return id;
    },
    async deployment(key: string): Promise<Deployment> {
      return (await get("look up the deployment", `/v13/deployments/${key}`)) as Deployment;
    },
  };
}

/** What the public address serves now: the rollback target. Read BEFORE anything is staged. */
export async function recordLive(access: Access, fetcher: typeof fetch = fetch): Promise<Live> {
  const vercel = api(access, fetcher);
  const id = await vercel.liveId();
  const found = await vercel.deployment(id);
  if (field(found?.id) !== id || found?.readyState !== "READY" || found?.target !== "production")
    throw new AliasError("the live deployment is not a READY Production deployment");
  // Our own label, else the commit the CLI records from git: only to name the rollback target, never to verify a release.
  const sha = field(found?.meta?.releaseSha || found?.meta?.githubCommitSha)
    .trim()
    .toLowerCase();
  return { id, releaseSha: FULL_SHA.test(sha) ? sha : "unlabelled" };
}

/** Fails unless every reading over the waiting window is still the deployment recorded before staging. */
export async function requireLiveUnchanged(
  access: Access & { liveBeforeId: string | undefined },
  fetcher: typeof fetch = fetch,
  waiting: Waiting = {},
): Promise<string> {
  const before = access.liveBeforeId ?? "";
  if (!DEPLOYMENT_ID.test(before))
    throw new AliasError("the live deployment was not recorded before staging");
  const vercel = api(access, fetcher);
  const attempts = Math.max(1, waiting.attempts ?? DEFAULT_ATTEMPTS);
  const sleep = waiting.sleep ?? pause;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const now = await vercel.liveId();
    if (now !== before)
      throw new AliasError(
        `LIVE CHANGED: the public address serves ${now}, not ${before}. CI moved nothing on purpose; the owner should restore ${before} in the Vercel dashboard`,
      );
    if (attempt < attempts) await sleep(waiting.delayMs ?? DEFAULT_DELAY_MS);
  }
  return before;
}

export type StagedRequest = Access & {
  deployUrl: string | undefined;
  liveBeforeId: string | undefined;
  expectedSha: string | undefined;
  expectedTree: string | undefined;
};
export type Staged = { id: string; url: string; sha: string; tree: string };

export async function verifyStaged(
  request: StagedRequest,
  fetcher: typeof fetch = fetch,
): Promise<Staged> {
  const host = hostOf(request.deployUrl);
  const sha = (request.expectedSha ?? "").trim().toLowerCase();
  const tree = (request.expectedTree ?? "").trim().toLowerCase();
  const vercel = api(request, fetcher);
  if (!VERCEL_HOST.test(host))
    throw new AliasError("the deployment URL is not a https://….vercel.app address");
  if (vercel.alias === host)
    throw new AliasError("the staged URL is the public Production address");
  if (!FULL_SHA.test(sha) || !FULL_SHA.test(tree))
    throw new AliasError("the expected release SHA and tree must be full 40-character hashes");

  const found = await vercel.deployment(encodeURIComponent(host));
  const id = field(found?.id);
  if (!DEPLOYMENT_ID.test(id)) throw new AliasError("no deployment id in the answer");
  if (hostOf(field(found?.url)) !== host)
    throw new AliasError("Vercel answered for a different deployment URL");
  if (id === request.liveBeforeId) throw new AliasError("the staged deployment is already live");
  if (found?.readyState !== "READY")
    throw new AliasError(
      `the deployment is ${field(found?.readyState) || "in an unknown state"}, not READY`,
    );
  if (found?.target !== "production")
    throw new AliasError(
      `the deployment's target is ${field(found?.target) || "unset"}, not production`,
    );
  if (found?.readySubstate === "PROMOTED")
    throw new AliasError("Vercel reports the deployment as PROMOTED, not staged");
  if (field(found?.meta?.releaseSha).trim().toLowerCase() !== sha)
    throw new AliasError("the deployment does not carry the release SHA being released");
  if (field(found?.meta?.releaseTree).trim().toLowerCase() !== tree)
    throw new AliasError("the deployment does not carry the tree being released");
  return { id, url: `https://${host}`, sha, tree };
}

export function readyReport(input: { staged: Staged; live: Live; liveAfterId: string }): string[] {
  const { staged, live, liveAfterId } = input;
  return [
    "## Staged Production release: READY FOR REVIEW, NOT LIVE",
    `- Staged: ${staged.url} (${staged.id})`,
    `- Commit ${staged.sha}, tree ${staged.tree}`,
    `- Live before: ${live.id}; live after: ${liveAfterId} (unchanged)`,
    `- Rollback target: ${live.id} (release ${live.releaseSha})`,
    "- HTTP app check: PENDING (owner). CI made no request to the staged app",
    `- Migration compatibility: NOT judged by this run. Migrations are already applied; confirm the recorded verdict for ${live.releaseSha}..${staged.sha} before promoting`,
    "- Runtime key ring and feedback delivery: NOT proven until after promotion (docs/deploy.md)",
    "- CI promoted nothing.",
    "",
    "Owner steps:",
    `1. Logged in to Vercel and SIGNED OUT of the app, open ${staged.url}: the sign-in pages load and the app pages send you to sign-in.`,
    "2. Confirm the migration verdict above, then promote this deployment from the Vercel dashboard.",
    "3. On the public address, with an existing authorized account, send one notes report and confirm it arrived upstream.",
    `4. If that fails, restore ${live.id} in the Vercel dashboard. A rollback changes the build, not database writes or sent reports.`,
  ];
}

/**
 * The whole CLI (scripts/staged-production.ts), so its failure order is testable. `record` returns the step outputs; `verify`
 * returns the ready report, and throws (never a report) unless the job succeeded so far, the public address is unchanged both
 * before and after, and the staged deployment is this commit.
 */
export async function runStaged(
  mode: string | undefined,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  waiting: Waiting = {},
): Promise<{ outputs: string[]; lines: string[] }> {
  const access = {
    alias: env.PRODUCTION_ALIAS ?? "",
    teamId: env.VERCEL_ORG_ID,
    token: env.VERCEL_TOKEN,
  };
  if (mode === "record") {
    const live = await recordLive(access, fetcher);
    return {
      outputs: [`id=${live.id}`, `sha=${live.releaseSha}`],
      lines: [`Live before staging (rollback target): ${live.id}, release ${live.releaseSha}`],
    };
  }
  if (mode !== "verify") throw new AliasError("usage: staged-production <record|verify>");

  const liveBeforeId = env.LIVE_BEFORE_ID;
  const unchanged = { ...access, liveBeforeId };
  // The public address first: whatever else went wrong, a move must be the message.
  const before = await requireLiveUnchanged(unchanged, fetcher, waiting);
  if (env.JOB_STATUS !== "success")
    throw new AliasError(
      `an earlier step did not succeed, so nothing is ready. The public address still serves ${before}`,
    );
  const staged = await verifyStaged(
    {
      ...unchanged,
      deployUrl: env.DEPLOY_URL,
      expectedSha: env.GITHUB_SHA,
      expectedTree: env.RELEASE_TREE,
    },
    fetcher,
  );
  const liveAfterId = await requireLiveUnchanged(unchanged, fetcher, { attempts: 1 });
  const live = { id: before, releaseSha: env.LIVE_BEFORE_SHA || "unlabelled" };
  return { outputs: [], lines: readyReport({ staged, live, liveAfterId }) };
}
