import { describe, expect, it } from "vitest";
import { PREVIEW_ORIGIN, PRODUCTION_ORIGIN } from "@/server/auth/request-origin";
import {
  feedbackRuntimeAllowed,
  LOCAL_FEEDBACK_ORIGIN,
  PREVIEW_FEEDBACK_ORIGIN,
  PRODUCTION_FEEDBACK_ORIGIN,
  feedbackEndpointOrigin,
} from "./availability";

describe("feedbackRuntimeAllowed", () => {
  it("uses the same stable Preview origin as authentication and deployment", () => {
    expect(PREVIEW_FEEDBACK_ORIGIN).toBe(PREVIEW_ORIGIN);
  });

  it("allows only the exact approved origin in a development build", () => {
    expect(feedbackRuntimeAllowed(LOCAL_FEEDBACK_ORIGIN, true, false, false)).toBe(true);
    for (const origin of [
      "http://127.0.0.1:8080",
      "http://localhost:3000",
      "https://localhost:8080",
      PREVIEW_FEEDBACK_ORIGIN,
      "https://packed-smart.vercel.app",
      null,
    ]) {
      expect(feedbackRuntimeAllowed(origin, true, false, false)).toBe(false);
    }
  });

  it("allows only the exact stable origin in a Preview build", () => {
    expect(feedbackRuntimeAllowed(PREVIEW_FEEDBACK_ORIGIN, false, true, false)).toBe(true);
    for (const origin of [
      "https://travel-packing-git-feature-example.vercel.app",
      "https://travel-packing-preview.vercel.app.evil.example",
      "http://travel-packing-preview.vercel.app",
      "https://packed-smart.vercel.app",
      LOCAL_FEEDBACK_ORIGIN,
      null,
    ]) {
      expect(feedbackRuntimeAllowed(origin, false, true, false)).toBe(false);
    }
  });

  it("stays off in Production even when the URL looks local or Preview-like", () => {
    expect(feedbackRuntimeAllowed(LOCAL_FEEDBACK_ORIGIN, false, false, false)).toBe(false);
    expect(feedbackRuntimeAllowed(PREVIEW_FEEDBACK_ORIGIN, false, false, false)).toBe(false);
  });

  it("lets the synthetic e2e build run on its isolated test port", () => {
    expect(feedbackRuntimeAllowed("http://localhost:3100", false, false, true)).toBe(true);
  });

  it("uses the same Production origin as the server and the deployment alias", () => {
    expect(PRODUCTION_FEEDBACK_ORIGIN).toBe(PRODUCTION_ORIGIN);
  });

  it("allows only the exact canonical Production origin, and only in a flagged Production build", () => {
    expect(
      feedbackRuntimeAllowed(PRODUCTION_FEEDBACK_ORIGIN, false, false, false, true),
    ).toBe(true);
    // Unflagged (the default, and everything today): dark even on the canonical address.
    expect(feedbackRuntimeAllowed(PRODUCTION_FEEDBACK_ORIGIN, false, false, false)).toBe(false);
    expect(feedbackRuntimeAllowed(PRODUCTION_FEEDBACK_ORIGIN, false, false, false, false)).toBe(
      false,
    );
    for (const origin of [
      "https://packed-smart-abc123-team.vercel.app",
      "https://packed-smart.vercel.app.evil.example",
      "http://packed-smart.vercel.app",
      "https://packed-smart.vercel.app:8443",
      "https://travel-packing-preview.vercel.app",
      LOCAL_FEEDBACK_ORIGIN,
      null,
    ]) {
      expect(feedbackRuntimeAllowed(origin, false, false, false, true)).toBe(false);
    }
  });

  it("does not let the Production bit open Preview or local origins, nor the Preview bit open Production", () => {
    expect(feedbackRuntimeAllowed(PREVIEW_FEEDBACK_ORIGIN, false, false, false, true)).toBe(false);
    expect(feedbackRuntimeAllowed(PRODUCTION_FEEDBACK_ORIGIN, false, true, false, false)).toBe(
      false,
    );
  });

  it("hands the SDK an https endpoint on the build's own approved origin", () => {
    expect(feedbackEndpointOrigin(true)).toBe(PRODUCTION_FEEDBACK_ORIGIN);
    expect(feedbackEndpointOrigin(false)).toBe(PREVIEW_FEEDBACK_ORIGIN);
  });
});
