// The Production feedback gate (build side). Production compiles feedback in only for VERCEL_ENV=production AND an explicit
// FEEDBACK_PRODUCTION_BUILD=1 in the build process, which the Production deploy sets. Screenshot capture stays out of every Production build.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FEEDBACK_ORIGIN } from "@/security/headers";
import {
  FEEDBACK_PRODUCTION_FLAG,
  FEEDBACK_PRODUCTION_PUBLIC_FLAG,
  productionFeedbackRequested,
} from "@/tooling/feedback-production";
import { checkDeployEnv } from "@/tooling/deploy-env";
import { screenshotsEnabled } from "@/tooling/feedback-screenshots";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const load = async () => {
  vi.resetModules();
  return (await import("../next.config")).default;
};
const CAPTURE = "@/features/feedback/screenshot-capture";
const REPORT_HOST = "@/features/feedback/FeedbackReportHost";
const ROUTES = "@/server/feedback/runtime";
const E2E_SEAM = "@/server/feedback/e2e-upstream";

function build(env: Record<string, string>) {
  vi.stubEnv("NEXT_PUBLIC_E2E_BUILD", "");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_ENV", "");
  vi.stubEnv(FEEDBACK_PRODUCTION_FLAG, "");
  vi.stubEnv("FEEDBACK_SCREENSHOTS", "");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

describe("productionFeedbackRequested", () => {
  it.each([
    [{ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "1" }, true],
    [{ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: " 1 " }, true],
    [{ VERCEL_ENV: "production" }, false],
    [{ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "0" }, false],
    [{ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "true" }, false],
    [{ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "" }, false],
    [{ VERCEL_ENV: "preview", FEEDBACK_PRODUCTION_BUILD: "1" }, false],
    [{ FEEDBACK_PRODUCTION_BUILD: "1" }, false],
    [{ VERCEL_ENV: "production", NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD: "1" }, false],
  ])("%j -> %s", (env, requested) => {
    expect(productionFeedbackRequested(env)).toBe(requested);
  });
});

describe("next.config: a flagged Production build", () => {
  it("compiles the feedback entry points and server routes in, bakes the public bit, and keeps the capture stub", async () => {
    build({ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "1", FEEDBACK_SCREENSHOTS: "0" });
    const config = await load();
    const alias = config.turbopack?.resolveAlias ?? {};
    expect(alias).not.toHaveProperty(REPORT_HOST);
    expect(alias).not.toHaveProperty(ROUTES);
    expect(alias[CAPTURE]).toBe("./src/features/feedback/screenshot-capture.disabled.ts");
    expect(alias).toHaveProperty(E2E_SEAM);
    expect(config.env?.[FEEDBACK_PRODUCTION_PUBLIC_FLAG]).toBe("1");
    expect(config.env?.NEXT_PUBLIC_FEEDBACK_PREVIEW_BUILD).toBe("0");
  });

  it("stubs the capture even if FEEDBACK_SCREENSHOTS is switched on, and in the webpack plugins", async () => {
    build({ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "1", FEEDBACK_SCREENSHOTS: "1" });
    const config = await load();
    expect(config.turbopack?.resolveAlias?.[CAPTURE]).toBeDefined();
    expect(screenshotsEnabled({ VERCEL_ENV: "production", FEEDBACK_SCREENSHOTS: "1" })).toBe(false);
  });

  it("keeps the Azure feedback origin out of the Production CSP (reports go to this app's own route)", async () => {
    build({ VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "1" });
    const config = await load();
    const rules = await config.headers?.();
    const csp = rules?.[0]?.headers.find((rule) => rule.key === "Content-Security-Policy")?.value;
    expect(csp).toContain("connect-src 'self';");
    expect(csp).not.toContain(FEEDBACK_ORIGIN);
    expect(csp).not.toMatch(/azurewebsites|\bwss?:|unsafe-eval/);
    expect(rules?.[0]?.headers.map((rule) => rule.key)).toHaveLength(7);
  });

  it.each([
    ["unset", { VERCEL_ENV: "production" }],
    ["0", { VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "0" }],
    ["not exactly 1", { VERCEL_ENV: "production", FEEDBACK_PRODUCTION_BUILD: "true" }],
    ["not a Production build", { VERCEL_ENV: "", FEEDBACK_PRODUCTION_BUILD: "1" }],
    ["a Preview build", { VERCEL_ENV: "preview", FEEDBACK_PRODUCTION_BUILD: "1" }],
  ])("the public Production bit stays 0 when the flag is %s", async (_name, env) => {
    build(env);
    const config = await load();
    expect(config.env?.[FEEDBACK_PRODUCTION_PUBLIC_FLAG]).toBe("0");
  });

  it("leaves Preview's feedback as it was: compiled in, Azure origin in the CSP, Production bit off", async () => {
    build({ VERCEL_ENV: "preview" });
    const config = await load();
    const alias = config.turbopack?.resolveAlias ?? {};
    expect(alias).not.toHaveProperty(REPORT_HOST);
    expect(alias).not.toHaveProperty(ROUTES);
    expect(config.env?.NEXT_PUBLIC_FEEDBACK_PREVIEW_BUILD).toBe("1");
    expect(config.env?.[FEEDBACK_PRODUCTION_PUBLIC_FLAG]).toBe("0");
    const rules = await config.headers?.();
    const csp = rules?.[0]?.headers.find((rule) => rule.key === "Content-Security-Policy")?.value;
    expect(csp).toContain(FEEDBACK_ORIGIN);
  });

  it("is dark without the flag: every feedback entry point and the routes are stubbed", async () => {
    build({ VERCEL_ENV: "production", FEEDBACK_SCREENSHOTS: "0" });
    const config = await load();
    const alias = config.turbopack?.resolveAlias ?? {};
    expect(alias[REPORT_HOST]).toBe("./src/features/feedback/feedback.disabled.tsx");
    expect(alias[ROUTES]).toBe("./src/server/feedback/runtime.disabled.ts");
    expect(alias[CAPTURE]).toBeDefined();
  });
});

describe("the flag never comes from a deployment setting", () => {
  const good = {
    DATABASE_URL: "postgres://u:p@ep-prod-1-pooler.example.test/db",
    DATABASE_URL_UNPOOLED: "postgres://u:p@ep-prod-1.example.test/db",
    NEON_AUTH_BASE_URL: "https://auth.example.test",
    NEON_AUTH_COOKIE_SECRET: "x".repeat(32),
    OWNER_EMAIL_ALLOWLIST: "owner@example.test",
  };
  it.each(["production", "preview"] as const)(
    "refuses both names in a %s environment, by name only",
    (target) => {
      for (const name of [FEEDBACK_PRODUCTION_FLAG, FEEDBACK_PRODUCTION_PUBLIC_FLAG]) {
        const problems = checkDeployEnv(
          target,
          { ...good, [name]: "1" },
          "ep-prod-1.example.test",
        ).filter((problem) => problem.startsWith(name));
        expect(problems).toEqual([`${name} must not be set in a ${target} environment`]);
      }
    },
  );
});
