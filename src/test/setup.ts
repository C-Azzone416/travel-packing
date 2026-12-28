import { afterEach } from "vitest";

import { installLocks } from "./fake-locks";

// Neither jsdom nor Node 22 has Web Locks, and without them the app opens no feedback outbox. Later Node versions do, so they are always
// replaced: the tests run the same everywhere. Each test file is one browser.
installLocks();

if (typeof document !== "undefined") {
  // Install the Stamps scheduler hook before Testing Library loads ReactDOM.
  await import("./deferred-passive-effects");
  const { cleanup } = await import("@testing-library/react");

  // Vitest globals are off, so Testing Library cannot register its own cleanup.
  afterEach(() => cleanup());
}
