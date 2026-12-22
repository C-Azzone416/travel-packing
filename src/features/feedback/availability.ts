export const LOCAL_FEEDBACK_ORIGIN = "http://localhost:8080";
export const PREVIEW_FEEDBACK_ORIGIN = "https://travel-packing-preview.vercel.app";
export const PRODUCTION_FEEDBACK_ORIGIN = "https://packed-smart.vercel.app";

/**
 * Runtime half of the deployment boundary. The build gate removes this feature altogether from Production; this
 * exact-origin check prevents an arbitrary Vercel deployment URL or a development server on another host/port from
 * starting the SDK. E2e builds are the sole exception and route every SDK request to a synthetic in-process service.
 */
export function feedbackRuntimeAllowed(
  origin: string | null,
  development: boolean,
  previewBuild: boolean,
  e2eBuild: boolean,
  productionBuild = false,
): boolean {
  return (
    e2eBuild ||
    (development && origin === LOCAL_FEEDBACK_ORIGIN) ||
    (previewBuild && origin === PREVIEW_FEEDBACK_ORIGIN) ||
    (productionBuild && origin === PRODUCTION_FEEDBACK_ORIGIN)
  );
}

/** The address handed to the SDK, which only checks that it is https; the app's own proxy route is what actually receives the report. */
export function feedbackEndpointOrigin(productionBuild: boolean): string {
  return productionBuild ? PRODUCTION_FEEDBACK_ORIGIN : PREVIEW_FEEDBACK_ORIGIN;
}

export const feedbackE2eBuild = process.env.NEXT_PUBLIC_E2E_BUILD === "1";
export const feedbackPreviewBuild = process.env.NEXT_PUBLIC_FEEDBACK_PREVIEW_BUILD === "1";
// Set by next.config.ts only for a Production build the deploy flagged (FEEDBACK_PRODUCTION_BUILD=1); "0" everywhere else.
export const feedbackProductionBuild = process.env.NEXT_PUBLIC_FEEDBACK_PRODUCTION_BUILD === "1";

export function feedbackRuntimeEnabled(): boolean {
  return feedbackRuntimeAllowed(
    typeof window === "undefined" ? null : window.location.origin,
    process.env.NODE_ENV === "development",
    feedbackPreviewBuild,
    feedbackE2eBuild,
    feedbackProductionBuild,
  );
}
