// Read-only runtime smoke for Production feedback (stage 3b). One anonymous GET of the canonical public origin's enrollment
// status route. A Production build flagged for feedback answers a signed-out caller with the APP's own 401 JSON
// (src/server/feedback/routes.ts: failure("UNAUTHENTICATED") -> {"v":1,"error":"UNAUTHENTICATED"}, cache-control: no-store).
// Anything else is a failure, never a pass: Vercel Authentication's 401 HTML page, the dark-build 404 stub (NOT_FOUND), a
// redirect, a 200, any other JSON, a network error or a timeout. It sends no cookie, header secret or body, follows no redirect,
// retries nothing and calls nothing upstream (the route answers before reaching the enrollment service or Framebriar).
// It proves only that the route is mounted and refuses anonymous callers; it does not prove that feedback works.
// Run it only after the alias is proven to serve this run's deployment (verify-production-alias). No tokens are used or printed.

export const PRODUCTION_FEEDBACK_ORIGIN = "https://packed-smart.vercel.app";
export const ENROLLMENT_PATH = "/api/feedback/enrollment";
export const SMOKE_TIMEOUT_MS = 10_000;

type SmokeFetch = (
  url: string,
  init: { method: "GET"; redirect: "manual"; headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

export interface FeedbackSmokeResult {
  ok: boolean;
  message: string;
}

const fail = (reason: string): FeedbackSmokeResult => ({
  ok: false,
  message: `Production feedback route smoke: FAILED. ${reason}`,
});

/** A bare origin, exactly the canonical one: no path, query, generated deployment or preview address. */
export function isCanonicalOrigin(value: string): boolean {
  return value === PRODUCTION_FEEDBACK_ORIGIN;
}

export async function smokeProductionFeedback(
  origin: string,
  fetchImpl: SmokeFetch,
  timeoutMs: number = SMOKE_TIMEOUT_MS,
): Promise<FeedbackSmokeResult> {
  if (!isCanonicalOrigin(origin))
    return fail(`Only ${PRODUCTION_FEEDBACK_ORIGIN} is checked; no generated or preview address.`);
  let response: Response;
  try {
    response = await fetchImpl(`${origin}${ENROLLMENT_PATH}`, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return fail("No answer (network error or timeout).");
  }
  const status = response.status;
  // Vercel Authentication also answers 401 and sets a nonce cookie; the app never sets a cookie on this route.
  if (response.headers.get("set-cookie") || response.headers.get("x-vercel-error"))
    return fail(
      `Status ${status} came from the platform, not the app (cookie or x-vercel-error present).`,
    );
  if (status !== 401) return fail(`Expected 401, got ${status}.`);
  if (!/^application\/json\b/i.test(response.headers.get("content-type") ?? ""))
    return fail("The 401 was not JSON (a platform page, not the app).");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return fail("The 401 body was not valid JSON.");
  }
  const keys = body && typeof body === "object" ? Object.keys(body).sort().join(",") : "";
  const { v, error } = (body ?? {}) as { v?: unknown; error?: unknown };
  if (keys !== "error,v" || v !== 1 || error !== "UNAUTHENTICATED")
    return fail("The 401 JSON was not exactly {v:1, error:UNAUTHENTICATED}.");
  return {
    ok: true,
    message: `Production feedback route smoke: PASSED. ${origin}${ENROLLMENT_PATH} refused an anonymous caller with the app's 401 UNAUTHENTICATED. This proves the route is mounted, not that feedback works.`,
  };
}
