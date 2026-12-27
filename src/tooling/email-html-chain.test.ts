// @vitest-environment node
// `domutils` is overridden to 4.1.0 (GHSA-42h4-gpjh-8xhf has no 3.x fix) under a chain that asks for 3.x:
// auth UI > @react-email/render > html-to-text > htmlparser2 > domutils. These load that exact installed chain, so an override
// or upgrade that breaks it fails here and not when an email is first rendered.
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = createRequire(path.resolve("package.json"));
const ui = createRequire(
  path.resolve(
    "node_modules/@neondatabase/auth-ui/node_modules/@daveyplate/better-auth-ui/package.json",
  ),
);
const components = createRequire(ui.resolve("@react-email/components"));
const render = createRequire(components.resolve("@react-email/render"));
const htmlToText = createRequire(render.resolve("html-to-text"));
const parser = createRequire(htmlToText.resolve("htmlparser2"));

describe("the email HTML chain on the overridden domutils", () => {
  it("resolves domutils to the patched release", () => {
    const entry = parser.resolve("domutils");
    expect(root(path.join(entry, "../../package.json")).version).toBe("4.1.0");
  });

  it("still converts an email to text", () => {
    const { convert } = render("html-to-text") as { convert: (html: string) => string };
    expect(
      convert(
        '<h1>Verify</h1><p>Hello <b>Alex</b> &amp; welcome.</p><a href="https://example.com/v?a=1&amp;b=2">Open</a><ul><li>one</li></ul>',
      ),
    ).toBe("VERIFY\n\nHello Alex & welcome.\n\nOpen [https://example.com/v?a=1&b=2]\n * one");
  });

  it("still lets htmlparser2 use domutils on the nodes it builds", () => {
    const { parseDocument, parseFeed, DomUtils } = htmlToText("htmlparser2");
    expect(DomUtils.textContent(parseDocument("<div><p>a</p><p>b</p></div>").children)).toBe("ab");
    expect(
      parseFeed("<rss><channel><item><title>i</title></item></channel></rss>").items[0].title,
    ).toBe("i");
  });
});
