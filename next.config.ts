import { resolve } from "node:path";
import type { NextConfig } from "next";
import { securityHeaders } from "./src/security/headers";
import { productionFeedbackRequested } from "./src/tooling/feedback-production";
import { screenshotsEnabled } from "./src/tooling/feedback-screenshots";

// Test-only modules are compiled in ONLY when the build sets NEXT_PUBLIC_E2E_BUILD=1 (Playwright's webServer does; no
// deployed build does). In every other build each import resolves to a stub that can never enable anything, so the
// real module is absent from the bundle. This holds for both bundlers (Turbopack, the default, and webpack via
// `next build --webpack`); CI builds with each and fails if any marker appears (scripts/check-no-e2e-in-build.ts).
const e2eBuild = process.env.NEXT_PUBLIC_E2E_BUILD === "1";
const previewBuild = process.env.VERCEL_ENV === "preview";
const productionBuild = process.env.VERCEL_ENV === "production";
// Preview deliberately omits feedback (the anonymous, SDK-free public install, #625): it is stubbed exactly like Production.
// Production feedback is dark unless the build process itself sets FEEDBACK_PRODUCTION_BUILD=1 (nothing does yet; see
// src/tooling/feedback-production.ts). Screenshot capture is a separate switch and stays off in every Production build.
const productionFeedback = productionFeedbackRequested();
const feedbackBuild =
  productionFeedback ||
  (!previewBuild && !productionBuild && (process.env.NODE_ENV === "development" || e2eBuild));

export const E2E_ONLY_MODULES: readonly { specifier: string; stub: string }[] = [
  // The fake sign-in (#9).
  { specifier: "@/server/auth/e2e-provider", stub: "./src/server/auth/e2e-provider.disabled.ts" },
  // The Postgres driver for the e2e database (#52).
  { specifier: "@/server/db/e2e-driver", stub: "./src/server/db/e2e-driver.disabled.ts" },
  // The seam that points the server's Framebriar client at the e2e fake service (#260).
  {
    specifier: "@/server/feedback/e2e-upstream",
    stub: "./src/server/feedback/e2e-upstream.disabled.ts",
  },
];

// Framebriar is compiled into exact local development and synthetic e2e builds ONLY. Every deployed build (Preview and
// Production, VERCEL_ENV set) and every ordinary non-development build replaces each app entry point with one inert module,
// so neither the UI nor the SDK's dynamic imports can enter it, and the deploy installs without the private SDK. The
// exact-origin runtime gate in availability.ts stays as a second line. E2e routes every SDK request to its in-process fake
// service; Vercel is forbidden from carrying the e2e flag by the deploy environment gate.
export const FEEDBACK_ONLY_MODULES: readonly { specifier: string; stub: string }[] = [
  {
    specifier: "@/features/feedback/account-closure-cleanup",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  // The Disconnect step of Close account (#261): imports the access provider and the feedback copy.
  {
    specifier: "@/features/feedback/CloseAccountFeedback",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  {
    specifier: "@/features/feedback/FeedbackAccess",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  // The warning before Sign out when feedback is still unsent (#325): its copy must not reach a hosted bundle.
  {
    specifier: "@/features/feedback/SignOutGuardSheet",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  {
    specifier: "@/features/feedback/FeedbackTabItem",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  {
    specifier: "@/features/feedback/FeedbackReportHost",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  {
    specifier: "@/features/feedback/FeedbackNotice",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  {
    specifier: "@/features/feedback/FeedbackSettings",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  // The Feedback entry in the trip editor's header (#296).
  {
    specifier: "@/features/feedback/FeedbackEditorEntry",
    stub: "./src/features/feedback/feedback.disabled.tsx",
  },
  // The account-scoped enrollment and report-proxy routes (#259): server-side, the same Preview/dev/e2e gate. Production's four
  // handlers answer 404 and import nothing, so no key ring, enrollment or Framebriar server code is in a Production build.
  {
    specifier: "@/server/feedback/runtime",
    stub: "./src/server/feedback/runtime.disabled.ts",
  },
];

// Screenshot capture is compiled in only when screenshots are switched on (#130): stable Preview, local development and
// e2e builds. In a Production build or with FEEDBACK_SCREENSHOTS=0 this import also resolves to a stub. The broader
// FEEDBACK_ONLY_MODULES gate above is what removes all feedback UI and SDK code from Production.
export const SCREENSHOT_ONLY_MODULES: readonly { specifier: string; stub: string }[] = [
  {
    specifier: "@/features/feedback/screenshot-capture",
    stub: "./src/features/feedback/screenshot-capture.disabled.ts",
  },
];

/** Every import this build replaces with a stub: the e2e-only modules unless this is an e2e build, the capture unless enabled. */
const stubbedModules = [
  ...(e2eBuild ? [] : E2E_ONLY_MODULES),
  ...(feedbackBuild ? [] : FEEDBACK_ONLY_MODULES),
  ...(screenshotsEnabled() ? [] : SCREENSHOT_ONLY_MODULES),
];

// The slice of webpack's config and API this file uses (Next does not export these types).
interface WebpackConfig {
  plugins?: unknown[];
}
interface WebpackApi {
  NormalModuleReplacementPlugin: new (
    pattern: RegExp,
    replace: (resource: { request: string }) => void,
  ) => unknown;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const nextConfig: NextConfig = {
  // The commit this build was made from, so feedback reports name the build (#131). Not a secret; the SDK takes only
  // 7 to 40 hex characters and the app turns anything else into null.
  env: {
    NEXT_PUBLIC_BUILD_SHA: process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.GITHUB_SHA ?? "",
    // Public build-mode bit, fixed here rather than trusted from a deployment setting. No Preview build carries feedback
    // any more, so it is always "0": even a stray stable-Preview-origin check in availability.ts cannot enable the controller.
    NEXT_PUBLIC_FEEDBACK_PREVIEW_BUILD: "0",
    // "1" only for a flagged Production build (FEEDBACK_PRODUCTION_BUILD); the server routes and the browser both read it
    // together with the exact Production origin.
    NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD: productionFeedback ? "1" : "0",
  },
  // Security headers on every route (#22). `next dev` is the only development run; builds are production.
  async headers() {
    return [
      {
        source: "/:path*",
        // The browser sends reports only to this app's own route; the Azure origin stays out of a Production policy.
        headers: securityHeaders(
          process.env.NODE_ENV === "development",
          feedbackBuild && !productionFeedback,
        ),
      },
    ];
  },
  turbopack: {
    resolveAlias: Object.fromEntries(
      stubbedModules.map(({ specifier, stub }) => [specifier, stub]),
    ),
  },
  webpack(config: WebpackConfig, { webpack }: { webpack: WebpackApi }) {
    if (stubbedModules.length > 0) {
      // Rewrites each request before any resolution (so it also beats tsconfig `paths`). Exact matches only.
      config.plugins = [
        ...(config.plugins ?? []),
        ...stubbedModules.map(
          ({ specifier, stub }) =>
            new webpack.NormalModuleReplacementPlugin(
              new RegExp(`^${escapeRegExp(specifier)}$`),
              (resource) => {
                resource.request = resolve(stub);
              },
            ),
        ),
      ];
    }
    return config;
  },
};

export default nextConfig;
