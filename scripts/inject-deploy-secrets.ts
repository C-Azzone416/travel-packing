// Usage: tsx scripts/inject-deploy-secrets.ts <path to the file `vercel pull` wrote>
// Reads the four build-time Secrets from the selected GitHub environment and replaces just those entries in the pulled
// file. Prints variable names and a keyed allowlist fingerprint only, never a value. TARGET must be preview or production.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { describeAllowlist } from "../src/server/auth/allowlist-fingerprint";
import {
  FRAMEBRIAR_KEYS_SECRET,
  INJECTED_SECRETS,
  applyFramebriarKeys,
  injectSecrets,
  pulledKeyRingIsReadable,
} from "../src/tooling/preview-secrets";

const file = process.argv[2];
if (!file) {
  console.error("usage: inject-deploy-secrets <env file>");
  process.exit(2);
}
const target = process.env.TARGET;
if (target !== "preview" && target !== "production") {
  console.error("deploy secrets: refused: TARGET must be preview or production");
  process.exit(1);
}

try {
  const result = injectSecrets(readFileSync(file, "utf8"), process.env);
  if (!result.ok) {
    for (const problem of result.problems) console.error(`${target} secrets: ${problem}`);
    process.exit(1);
  }
  // Preview: optional (a missing or invalid ring just leaves enrollment unavailable). Production: the ring is runtime-only, so no
  // value is taken from this process, the pulled entry is removed, and a readable one stops the run.
  if (target === "production" && pulledKeyRingIsReadable(result.text)) {
    console.error(
      `production secrets: ${FRAMEBRIAR_KEYS_SECRET} is readable through vercel pull; store it in Vercel as Sensitive. Nothing was built.`,
    );
    process.exit(1);
  }
  const keys = applyFramebriarKeys(result.text, target === "preview" ? process.env : {});
  writeFileSync(file, keys.text);
  chmodSync(file, 0o600);
  console.log(`${target} secrets: injected ${INJECTED_SECRETS.join(", ")} (values not shown)`);
  console.log(
    target === "production"
      ? `${target} secrets: ${FRAMEBRIAR_KEYS_SECRET} left to the Vercel runtime (not read by this build)`
      : `${target} secrets: ${FRAMEBRIAR_KEYS_SECRET} ${keys.state}${keys.state === "injected" ? "" : " (account feedback enrollment stays unavailable)"}`,
  );
  const allowlist = describeAllowlist(
    process.env.OWNER_EMAIL_ALLOWLIST,
    process.env.NEON_AUTH_COOKIE_SECRET ?? "",
  );
  console.log(
    `${target} secrets: allowlist ${allowlist.entries} entries (${allowlist.malformed} malformed), fingerprint ${allowlist.fingerprint}`,
  );
} catch {
  console.error(`${target} secrets: failed to update the env file`);
  process.exit(1);
}
