// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { redirect } from "next/navigation";
import { describe, expect, it, vi } from "vitest";
import { useSignOut } from "./use-sign-out";

const feedback = vi.hoisted(() => ({ clear: vi.fn() }));
vi.mock("@/features/feedback/FeedbackAccess", async (actual) => ({
  ...(await actual<typeof import("@/features/feedback/FeedbackAccess")>()),
  useFeedbackSignOut: () => feedback.clear,
}));

describe("useSignOut", () => {
  it("signs out where feedback is not built in (nothing to clear), with no sheet open", async () => {
    const signOut = vi.fn(async () => undefined);
    const { result } = renderHook(() => useSignOut(signOut));
    await result.current.action();
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(result.current.sheet).toBeTruthy();
  });

  it("resumes feedback when ending the session fails, and passes the failure on", async () => {
    const resume = vi.fn();
    feedback.clear.mockResolvedValueOnce(resume);
    const failure = new Error("network");
    const { result } = renderHook(() => useSignOut(() => Promise.reject(failure)));
    await expect(result.current.action()).rejects.toBe(failure);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("does not resume when the sign-out redirects", async () => {
    const resume = vi.fn();
    feedback.clear.mockResolvedValueOnce(resume);
    const { result } = renderHook(() => useSignOut(async () => redirect("/sign-in")));
    await expect(result.current.action()).rejects.toThrow("NEXT_REDIRECT");
    expect(resume).not.toHaveBeenCalled();
  });

  it("leaves feedback closed when the session ends", async () => {
    const resume = vi.fn();
    feedback.clear.mockResolvedValueOnce(resume);
    const { result } = renderHook(() => useSignOut(async () => undefined));
    await result.current.action();
    expect(resume).not.toHaveBeenCalled();
  });

  it("is a no-op without a sign-out action (a Nav with nobody signed in never calls it)", async () => {
    const { result } = renderHook(() => useSignOut(undefined));
    await expect(result.current.action()).resolves.toBeUndefined();
  });
});
