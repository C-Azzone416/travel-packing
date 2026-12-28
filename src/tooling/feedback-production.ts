// The explicit, repo-controlled switch for Production feedback (dark until the deploy workflow sets it; this change does not).
// A Production build compiles feedback in only when VERCEL_ENV is production AND FEEDBACK_PRODUCTION_BUILD is exactly 1 in the
// build process's own environment. The flag is never read from a deployment setting: check-deploy-env refuses it, and its baked
// public twin, in the pulled Vercel environment (deploy-env.ts), so Vercel configuration can neither enable nor fake it.

type Env = Record<string, string | undefined>;

export const FEEDBACK_PRODUCTION_FLAG = "FEEDBACK_PRODUCTION_BUILD";
export const FEEDBACK_PRODUCTION_PUBLIC_FLAG = "NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD";

export function productionFeedbackRequested(env: Env = process.env): boolean {
  return env.VERCEL_ENV === "production" && env[FEEDBACK_PRODUCTION_FLAG]?.trim() === "1";
}
