import { describe, expect, it } from "vitest";
import {
  ENROLLMENT_PATH,
  PRODUCTION_FEEDBACK_ORIGIN,
  smokeProductionFeedback,
} from "./production-feedback-smoke";

const ORIGIN = PRODUCTION_FEEDBACK_ORIGIN;
const appBody = { v: 1, error: "UNAUTHENTICATED" };
const json = (body: unknown, status = 401, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

function run(answer: Response | "throw" | "timeout", origin = ORIGIN) {
  const seen: {
    url: string;
    init: Parameters<Parameters<typeof smokeProductionFeedback>[1]>[1];
  }[] = [];
  const result = smokeProductionFeedback(
    origin,
    async (url, init) => {
      seen.push({ url, init });
      if (answer === "throw") throw new Error("network");
      if (answer === "timeout")
        return new Promise<Response>((_, reject) =>
          init.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
      return answer;
    },
    answer === "timeout" ? 5 : undefined,
  );
  return { result, seen };
}

describe("smokeProductionFeedback", () => {
  it("passes on the app's exact 401 UNAUTHENTICATED JSON, with one cookie-free manual-redirect GET", async () => {
    const { result, seen } = run(json(appBody));
    const out = await result;
    expect(out.ok).toBe(true);
    expect(out.message).toContain("not that feedback works");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${ORIGIN}${ENROLLMENT_PATH}`);
    expect(seen[0].init.method).toBe("GET");
    expect(seen[0].init.redirect).toBe("manual");
    expect(Object.keys(seen[0].init.headers)).toEqual(["accept"]);
  });

  it.each([
    [
      "Vercel Authentication 401 HTML",
      new Response("<html>Authentication Required</html>", {
        status: 401,
        headers: { "content-type": "text/html", "set-cookie": "_vercel_sso_nonce=x" },
      }),
    ],
    [
      "401 HTML without a cookie",
      new Response("<html></html>", { status: 401, headers: { "content-type": "text/html" } }),
    ],
    [
      "a platform 401 JSON with a nonce cookie",
      json(appBody, 401, { "set-cookie": "_vercel_sso_nonce=x" }),
    ],
    ["a platform error header", json(appBody, 401, { "x-vercel-error": "DEPLOYMENT_NOT_FOUND" })],
    ["the dark 404 stub", json({ v: 1, error: "NOT_FOUND" }, 404)],
    ["a plain 404", new Response("Not found", { status: 404 })],
    ["a redirect", new Response(null, { status: 307, headers: { location: "/sign-in" } })],
    ["a 200", json(appBody, 200)],
    ["a 403", json({ v: 1, error: "FORBIDDEN" }, 403)],
    ["wrong error code", json({ v: 1, error: "FORBIDDEN" })],
    ["wrong version", json({ v: 2, error: "UNAUTHENTICATED" })],
    ["extra fields", json({ ...appBody, extra: true })],
    ["a non-object body", json("UNAUTHENTICATED")],
    ["a null body", json(null)],
    [
      "invalid JSON",
      new Response("{", { status: 401, headers: { "content-type": "application/json" } }),
    ],
  ])("fails on %s", async (_name, response) => {
    expect((await run(response).result).ok).toBe(false);
  });

  it("fails on a network error and on a timeout, without retrying", async () => {
    const thrown = run("throw");
    expect((await thrown.result).ok).toBe(false);
    expect(thrown.seen).toHaveLength(1);
    const slow = run("timeout");
    expect((await slow.result).ok).toBe(false);
    expect(slow.seen).toHaveLength(1);
  });

  it.each([
    "https://packed-smart.vercel.app/",
    "http://packed-smart.vercel.app",
    "https://packed-smart-abc123-team.vercel.app",
    "https://packed-smart-git-develop-team.vercel.app",
    "https://packed-smart.vercel.app/api/feedback",
    "",
  ])("refuses %j without any request", async (origin) => {
    const { result, seen } = run(json(appBody), origin);
    expect((await result).ok).toBe(false);
    expect(seen).toHaveLength(0);
  });

  it("never prints a body, header or cookie", async () => {
    const out = await run(json(appBody, 401, { "set-cookie": "secret=abc" })).result;
    expect(out.message).not.toContain("abc");
  });
});
