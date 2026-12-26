// How much of CI a run must do (#91). The rules, all fail-safe (anything unexpected runs everything):
//
//   draft pull request -> "quick": the static checks and the secret scan only. The run then FAILS on purpose, so a draft can
//                         never be mistaken for a validated head. Marking the PR ready runs the full suite.
//   anything else      -> "full"
//
// A push to develop is ALWAYS full, even when its files equal a validated pull request head (#455). The `main` bridge accepts only
// a develop push run whose heavy jobs all succeeded, and a deploy must not rest on a pull request run, which that pull request
// could have edited.

export type CiMode = "quick" | "full";

export interface ModeInput {
  event: string;
  draft: boolean;
}

export interface ModeDecision {
  mode: CiMode;
  /** One sentence for the log; names no secret and no value. */
  reason: string;
}

export function decideMode(input: ModeInput): ModeDecision {
  if (input.event === "pull_request" && input.draft) {
    return {
      mode: "quick",
      reason:
        "draft pull request: only the quick checks run, and this check will fail until it is marked ready",
    };
  }
  return { mode: "full", reason: "full validation" };
}

/**
 * Whether the pull request is a draft RIGHT NOW. The event payload is a snapshot, and events can arrive out of order (a push
 * and "ready for review" a second apart): a stale "draft" payload on the newest run would leave a ready pull request with
 * only the quick checks. So the live answer wins; when it cannot be read, the answer is "not a draft", which runs everything.
 */
export function resolveDraft(live: string | null): boolean {
  return live?.trim() === "true";
}
