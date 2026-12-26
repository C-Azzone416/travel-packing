import { afterEach } from "vitest";

if (typeof document !== "undefined") {
  // Install the Stamps scheduler hook before Testing Library loads ReactDOM.
  await import("./deferred-passive-effects");
  const { cleanup } = await import("@testing-library/react");

  // Vitest globals are off, so Testing Library cannot register its own cleanup.
  afterEach(() => cleanup());
}
