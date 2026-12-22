// The Production flag reaches the server routes as a BUILD-time constant: next.config.ts bakes NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD
// into the bundle (nextConfig.env inlines only the literal expression process.env.NEXT_PUBLIC_..., never a lookup on the env object),
// while a deployed function's runtime environment carries VERCEL_ENV but never this variable. These tests use the DEFAULT
// environment (no injected env argument) so they exercise the module's baked constant, not the matrix helpers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const FLAG = "NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD";
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Loads routes.ts as a bundle would: the variable exists while the module is evaluated (baked), then is gone at "runtime". */
async function loadBaked(baked: string | undefined, runtime: Record<string, string | undefined>) {
  vi.resetModules();
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PUBLIC_E2E_BUILD", "");
  if (baked !== undefined) vi.stubEnv(FLAG, baked);
  else vi.stubEnv(FLAG, "");
  const routes = await import("./routes");
  // Runtime: the flag is not in the function's environment (Vercel never sets it), only VERCEL_ENV and friends are.
  vi.stubEnv(FLAG, "");
  for (const [name, value] of Object.entries(runtime))
    if (value !== undefined) vi.stubEnv(name, value);
  return routes;
}

const request = new Request("https://packed-smart-abc123-team.vercel.app/api/feedback/reports");

describe("the baked Production flag survives a runtime that does not carry it", () => {
  it("enables the server and trusts the canonical origin when baked 1 and the runtime has only VERCEL_ENV=production", async () => {
    const routes = await loadBaked("1", { VERCEL_ENV: "production" });
    expect(routes.feedbackServerEnabled()).toBe(true);
    expect(routes.trustedOrigins(request)).toEqual(["https://packed-smart.vercel.app"]);
  });

  it.each([undefined, "0", "true", "2"])("stays dark when baked %s", async (baked) => {
    const routes = await loadBaked(baked, { VERCEL_ENV: "production" });
    expect(routes.feedbackServerEnabled()).toBe(false);
    expect(routes.trustedOrigins(request)).toEqual([]);
  });

  it("a runtime-only flag cannot enable it (baked 0, runtime 1)", async () => {
    const routes = await loadBaked("0", { VERCEL_ENV: "production", [FLAG]: "1" });
    expect(routes.feedbackServerEnabled()).toBe(false);
  });

  it("a Production-baked bundle is dark under any other runtime (misdeployed Preview, local, e2e, VERCEL_ENV unset)", async () => {
    for (const runtime of [
      { VERCEL_ENV: "preview" },
      { VERCEL_ENV: "preview", NODE_ENV: "development" },
      { NODE_ENV: "development" },
      { NEXT_PUBLIC_E2E_BUILD: "1" },
      { VERCEL_ENV: "preview", NEXT_PUBLIC_E2E_BUILD: "1" },
      { VERCEL_ENV: "" },
      {},
    ]) {
      const routes = await loadBaked("1", runtime);
      expect(routes.feedbackServerEnabled(), JSON.stringify(runtime)).toBe(false);
      expect(routes.trustedOrigins(request), JSON.stringify(runtime)).toEqual([]);
    }
  });

  it("stays dark for every other target even when baked 1", async () => {
    for (const runtime of [{}, { VERCEL_ENV: "development" }, { NODE_ENV: "production" }]) {
      const routes = await loadBaked("1", runtime);
      expect(routes.feedbackServerEnabled()).toBe(false);
      expect(routes.trustedOrigins(request)).toEqual([]);
    }
  });
});

describe("the bundler can inline the flag", () => {
  // `{ ...process.env }` or `env[FLAG]` is not inlined by Next; only this exact expression is. Keep it, in both consumers.
  it.each(["src/server/feedback/routes.ts", "src/features/feedback/availability.ts"])(
    "%s reads the literal process.env.%s once at module level",
    (file) => {
      const source = readFileSync(join(process.cwd(), file), "utf8");
      expect(source.match(new RegExp(`process\\.env\\.${FLAG}\\b`, "g"))).toHaveLength(1);
      expect(source).toMatch(new RegExp(`^(export )?const \\w+ = process\\.env\\.${FLAG}`, "m"));
    },
  );
});
