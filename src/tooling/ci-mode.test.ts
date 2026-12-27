import { describe, expect, it } from "vitest";
import { decideMode, resolveDraft } from "./ci-mode";

describe("decideMode", () => {
  it("a draft pull request is quick", () => {
    const decision = decideMode({ event: "pull_request", draft: true });
    expect(decision.mode).toBe("quick");
    expect(decision.reason).toMatch(/will fail until it is marked ready/);
  });

  it.each([
    ["a ready pull request", { event: "pull_request", draft: false }],
    // #455: a push is always validated again, whatever a pull request run already showed (the bridge and the deploy read it).
    ["a push (develop or main), never reused", { event: "push", draft: false }],
    ["a draft flag on a push (meaningless)", { event: "push", draft: true }],
    ["an event it has never heard of", { event: "schedule", draft: false }],
  ])("%s is full", (_name, input) => {
    expect(decideMode(input)).toEqual({ mode: "full", reason: "full validation" });
  });
});

describe("resolveDraft", () => {
  it("is a draft only when the live answer says exactly so", () => {
    expect(resolveDraft("true")).toBe(true);
    expect(resolveDraft("true\n")).toBe(true);
    expect(resolveDraft("false")).toBe(false);
  });

  it("fails safe to full validation when the live answer is missing or odd", () => {
    for (const odd of [null, "", "null", "TRUE?", "yes"]) expect(resolveDraft(odd)).toBe(false);
  });
});
