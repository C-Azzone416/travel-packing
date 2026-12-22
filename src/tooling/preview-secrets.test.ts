import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { describeAllowlist } from "../server/auth/allowlist-fingerprint";
import { checkDeployEnv, parseBuildEnvFile, REDACTION_MARKER } from "./deploy-env";
import {
  FRAMEBRIAR_KEYS_SECRET,
  applyFramebriarKeys,
  formatEnvLine,
  INJECTED_SECRETS,
  injectSecrets,
  readBack,
} from "./preview-secrets";

// The reader `vercel build` uses (Vercel CLI 64.5.0 bundles dotenv@4.0.0), copied verbatim as an independent oracle so
// these tests do not just agree with our own parseEnvFile.
function dotenv4Parse(src: string): Record<string, string> {
  const obj: Record<string, string> = {};
  src
    .toString()
    .split("\n")
    .forEach((line) => {
      const keyValueArr = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (keyValueArr != null) {
        const key = keyValueArr[1];
        let value = keyValueArr[2] ? keyValueArr[2] : "";
        const len = value ? value.length : 0;
        if (len > 0 && value.charAt(0) === '"' && value.charAt(len - 1) === '"') {
          value = value.replace(/\\n/gm, "\n");
        }
        value = value.replace(/(^['"]|['"]$)/g, "").trim();
        obj[key] = value;
      }
    });
  return obj;
}

const PULLED = [
  "# Created by Vercel CLI",
  `DATABASE_URL="${REDACTION_MARKER}"`,
  `DATABASE_URL_UNPOOLED="${REDACTION_MARKER}"`,
  'LOCATION_PROVIDER="open-meteo"',
  `NEON_AUTH_COOKIE_SECRET="${REDACTION_MARKER}"`,
  'NEON_AUTH_BASE_URL="https://auth.example.test"',
  `OWNER_EMAIL_ALLOWLIST="${REDACTION_MARKER}"`,
  'VERCEL_ENV="preview"',
  "",
].join("\n");

const SECRETS = {
  DATABASE_URL: "postgres://u:p@ep-prev-1-pooler.us-east-2.aws.neon.tech/db",
  DATABASE_URL_UNPOOLED: "postgres://u:p@ep-prev-1.us-east-2.aws.neon.tech/db",
  OWNER_EMAIL_ALLOWLIST: "a@example.test,b@example.test",
  NEON_AUTH_COOKIE_SECRET: "k".repeat(40),
};

function inject(file: string, secrets: Record<string, string | undefined>) {
  const result = injectSecrets(file, secrets);
  if (!result.ok) throw new Error(`unexpected refusal: ${result.problems.join("; ")}`);
  return result.text;
}

describe("injectSecrets", () => {
  it("replaces exactly the four marker entries and keeps every other line as it was", () => {
    const text = inject(PULLED, SECRETS);
    const before = PULLED.split("\n");
    const after = text.split("\n");
    expect(after).toEqual([
      "# Created by Vercel CLI",
      `DATABASE_URL="${SECRETS.DATABASE_URL}"`,
      `DATABASE_URL_UNPOOLED="${SECRETS.DATABASE_URL_UNPOOLED}"`,
      'LOCATION_PROVIDER="open-meteo"',
      `NEON_AUTH_COOKIE_SECRET="${SECRETS.NEON_AUTH_COOKIE_SECRET}"`,
      'NEON_AUTH_BASE_URL="https://auth.example.test"',
      `OWNER_EMAIL_ALLOWLIST="${SECRETS.OWNER_EMAIL_ALLOWLIST}"`,
      'VERCEL_ENV="preview"',
      "",
    ]);
    expect(after.filter((line) => !before.includes(line))).toHaveLength(4);
    expect(text).not.toContain(REDACTION_MARKER);
  });

  it("makes the file pass the validator that would have rejected the pulled one", () => {
    const base = { LOCATION_PROVIDER: "open-meteo" };
    const prod = "ep-prod-9.us-east-2.aws.neon.tech";
    expect(
      checkDeployEnv("preview", { ...base, ...parseBuildEnvFile(PULLED) }, prod).join("\n"),
    ).toMatch(/redaction marker/);
    expect(checkDeployEnv("preview", parseBuildEnvFile(inject(PULLED, SECRETS)), prod)).toEqual([]);
  });

  it("appends an entry the pull did not write, and drops duplicate lines for the same name", () => {
    const file = `DATABASE_URL="old1"\nOTHER=1\nDATABASE_URL="old2"\n`;
    const lines = inject(file, SECRETS).split("\n");
    expect(lines.filter((line) => line.startsWith("DATABASE_URL="))).toHaveLength(1);
    expect(lines[0]).toBe(`DATABASE_URL="${SECRETS.DATABASE_URL}"`);
    expect(lines[1]).toBe("OTHER=1");
    for (const name of INJECTED_SECRETS) {
      expect(lines.filter((line) => line.startsWith(`${name}=`))).toHaveLength(1);
    }
  });

  it("keeps CRLF line endings, and works on a file with no trailing newline", () => {
    const crlf = inject(PULLED.replace(/\n/g, "\r\n"), SECRETS);
    expect(crlf).toContain("\r\n");
    expect(crlf.replace(/\r\n/g, "")).not.toContain("\n");
    expect(readBack(crlf)).toEqual(SECRETS);
    expect(readBack(inject(PULLED.trimEnd(), SECRETS))).toEqual(SECRETS);
  });

  it("does not treat a longer name or an export line as the entry", () => {
    const file = 'DATABASE_URL_OTHER="x"\nexport DATABASE_URL="y"\n';
    const text = inject(file, SECRETS);
    expect(text).toContain('DATABASE_URL_OTHER="x"');
    expect(text).toContain('export DATABASE_URL="y"');
    expect(dotenv4Parse(text).DATABASE_URL).toBe(SECRETS.DATABASE_URL);
  });
});

describe("what the build reads back (the real dotenv 4 reader as the oracle)", () => {
  it.each([
    ["a double quote inside", 'pa"ss"word-with-a-long-enough-length-1234'],
    ["a quote at each end", '"quoted-secret-with-a-long-enough-length-12"'],
    ["single quotes at each end", "'single-quoted-secret-long-enough-length-1'"],
    ["a backslash", "pa\\ss\\word-with-a-long-enough-length-1234"],
    ["a trailing backslash", "ends-with-a-backslash-and-is-long-enough\\"],
    ["a dollar sign", "$HOME-and-${PATH}-secret-with-a-long-length"],
    ["a hash", "abc#def # not a comment secret value long enough"],
    ["an equals sign and spaces", "a = b = c secret value that is long enough"],
    ["a real newline", "line one of the secret\nline two of the secret x"],
    ["two real newlines in a row", "first part of it\n\nsecond part of the secret"],
    ["unicode", "pässwörd-日本語-secret-value-that-is-long-enough"],
  ])("round-trips a value with %s", (_name, value) => {
    const text = inject(PULLED, { ...SECRETS, NEON_AUTH_COOKIE_SECRET: value });
    expect(dotenv4Parse(text).NEON_AUTH_COOKIE_SECRET).toBe(value);
    expect(parseBuildEnvFile(text).NEON_AUTH_COOKIE_SECRET).toBe(value);
    // The other entries are unaffected by the odd one.
    expect(dotenv4Parse(text).DATABASE_URL).toBe(SECRETS.DATABASE_URL);
  });

  it("writes an injection-shaped value as one line of data, never as a second assignment", () => {
    const value = 'x"\nEVIL="1';
    const text = inject(PULLED, { ...SECRETS, NEON_AUTH_COOKIE_SECRET: value });
    expect(dotenv4Parse(text).EVIL).toBeUndefined();
    expect(dotenv4Parse(text).NEON_AUTH_COOKIE_SECRET).toBe(value);
    expect(text.split("\n").filter((line) => line.startsWith("EVIL")).length).toBe(0);
  });

  it("formats a line with the newline escaped", () => {
    expect(formatEnvLine("A", "x\ny")).toBe('A="x\\ny"');
  });
});

describe("injectSecrets fails closed, naming only the variable", () => {
  it.each(INJECTED_SECRETS)("a missing %s", (name) => {
    const result = injectSecrets(PULLED, { ...SECRETS, [name]: undefined });
    expect(result).toEqual({ ok: false, problems: [`${name} is missing or empty`] });
  });

  it.each(INJECTED_SECRETS)("an empty or blank %s", (name) => {
    for (const value of ["", "   ", "\n"]) {
      expect(injectSecrets(PULLED, { ...SECRETS, [name]: value })).toEqual({
        ok: false,
        problems: [`${name} is missing or empty`],
      });
    }
  });

  it("reports every missing one in one go", () => {
    const result = injectSecrets(PULLED, {});
    expect(result).toEqual({
      ok: false,
      problems: INJECTED_SECRETS.map((name) => `${name} is missing or empty`),
    });
  });

  it.each([
    [
      "leading whitespace",
      " secret-value-that-is-long-enough-for-use",
      /leading or trailing whitespace/,
    ],
    [
      "a trailing newline",
      "secret-value-that-is-long-enough-for-use\n",
      /leading or trailing whitespace/,
    ],
    ["a carriage return", "secret-value-that-is\r-long-enough-for-use", /cannot be written/],
    ["a NUL", "secret-value-that-is\0-long-enough-for-use", /cannot be written/],
    [
      "a line separator",
      `secret-value-that-is${String.fromCharCode(0x2028)}-long-enough`,
      /cannot be written/,
    ],
    [
      "a paragraph separator",
      `secret-value-that-is${String.fromCharCode(0x2029)}-long-enough`,
      /cannot be written/,
    ],
    [
      "a literal backslash-n",
      "secret-value-that-is\\n-long-enough-for-use",
      /backslash followed by n/,
    ],
  ])("refuses a value with %s, never repeating it", (_name, value, message) => {
    const result = injectSecrets(PULLED, { ...SECRETS, NEON_AUTH_COOKIE_SECRET: value });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/^NEON_AUTH_COOKIE_SECRET /);
    expect(result.problems[0]).toMatch(message);
    expect(result.problems[0]).not.toContain(value.trim().slice(0, 12));
  });

  it("never puts any value in a problem message", () => {
    const result = injectSecrets(PULLED, {
      ...SECRETS,
      DATABASE_URL: "",
      OWNER_EMAIL_ALLOWLIST: " b@example.test",
    });
    expect(JSON.stringify(result)).not.toMatch(/postgres|example\.test|kkkk/);
  });
});

describe("the script", () => {
  const dir = mkdtempSync(join(tmpdir(), "inject-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const tsx = join(process.cwd(), "node_modules", ".bin", "tsx");
  const script = join(process.cwd(), "scripts", "inject-deploy-secrets.ts");

  function run(file: string, env: Record<string, string | undefined>) {
    // A clean environment: only what the test passes (PATH for node).
    return spawnSync(tsx, [script, file], {
      env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
  }

  const RING = JSON.stringify({
    current: "k1",
    keys: { k1: Buffer.alloc(32, 7).toString("base64") },
  });

  it.each(["preview", "production"] as const)(
    "injects for a %s run, prints names only, and writes the file readable by its owner alone",
    (target) => {
      const file = join(dir, `ok-${target}.env`);
      writeFileSync(file, PULLED.replace('VERCEL_ENV="preview"', `VERCEL_ENV="${target}"`));
      // Neither needs a key ring.
      const result = run(file, { TARGET: target, ...SECRETS });
      expect(result.status).toBe(0);
      const expectedPrint = describeAllowlist(
        SECRETS.OWNER_EMAIL_ALLOWLIST,
        SECRETS.NEON_AUTH_COOKIE_SECRET,
      );
      expect(result.stdout).toBe(
        `${target} secrets: injected DATABASE_URL, DATABASE_URL_UNPOOLED, OWNER_EMAIL_ALLOWLIST, NEON_AUTH_COOKIE_SECRET (values not shown)\n` +
          (target === "production"
            ? `${target} secrets: FRAMEBRIAR_CREDENTIAL_KEYS left to the Vercel runtime (not read by this build)\n`
            : `${target} secrets: FRAMEBRIAR_CREDENTIAL_KEYS omitted (account feedback enrollment stays unavailable)\n`) +
          `${target} secrets: allowlist ${expectedPrint.entries} entries (${expectedPrint.malformed} malformed), fingerprint ${expectedPrint.fingerprint}\n`,
      );
      expect(result.stdout).toMatch(
        /allowlist 2 entries \(0 malformed\), fingerprint [0-9a-f]{12}\n$/,
      );
      expect(`${result.stdout}${result.stderr}`).not.toMatch(/postgres|example\.test|kkkk/);
      expect(dotenv4Parse(readFileSync(file, "utf8"))).toMatchObject(SECRETS);
      expect(statSync(file).mode & 0o077).toBe(0);
    },
  );

  it.each([
    ["absent from the process and the file", undefined, ""],
    ["handed in by the process", RING, ""],
    ["a redacted Vercel entry", undefined, 'FRAMEBRIAR_CREDENTIAL_KEYS="[SENSITIVE]"\n'],
    ["an empty entry", RING, 'FRAMEBRIAR_CREDENTIAL_KEYS=""\n'],
  ])("keeps the key ring out of a Production build: %s", (name, value, entry) => {
    const file = join(dir, `ring-${name.replace(/\W/g, "")}.env`);
    writeFileSync(
      file,
      `${PULLED.replace('VERCEL_ENV="preview"', 'VERCEL_ENV="production"')}${entry}`,
    );
    const result = run(file, {
      TARGET: "production",
      ...SECRETS,
      FRAMEBRIAR_CREDENTIAL_KEYS: value,
    });
    expect(result.status).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain("FRAMEBRIAR_CREDENTIAL_KEYS");
  });

  it("stops a Production run whose pulled file holds a readable ring, without echoing it", () => {
    const file = join(dir, "readable-ring.env");
    writeFileSync(file, `${PULLED}FRAMEBRIAR_CREDENTIAL_KEYS="readable-canary-value"\n`);
    const before = readFileSync(file, "utf8");
    const result = run(file, { TARGET: "production", ...SECRETS });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      "production secrets: FRAMEBRIAR_CREDENTIAL_KEYS is readable through vercel pull; store it in Vercel as Sensitive. Nothing was built.\n",
    );
    expect(`${result.stdout}${result.stderr}`).not.toContain("canary-value");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("Preview still goes on without a key ring (retained, optional)", () => {
    const file = join(dir, "preview-no-ring.env");
    writeFileSync(file, PULLED);
    const result = run(file, { TARGET: "preview", ...SECRETS });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("FRAMEBRIAR_CREDENTIAL_KEYS omitted");
  });

  it.each([[undefined], [""], ["Preview"], ["prod"]])(
    "refuses when TARGET is %j and leaves the file alone",
    (target) => {
      const file = join(dir, `refused-${String(target)}.env`);
      writeFileSync(file, PULLED);
      const result = run(file, { TARGET: target, ...SECRETS });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("deploy secrets: refused: TARGET must be preview or production\n");
      expect(readFileSync(file, "utf8")).toBe(PULLED);
    },
  );

  it("fails closed on a missing secret, naming only the variable, and leaves the file alone", () => {
    const file = join(dir, "missing.env");
    writeFileSync(file, PULLED);
    const result = run(file, { TARGET: "preview", ...SECRETS, NEON_AUTH_COOKIE_SECRET: undefined });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("preview secrets: NEON_AUTH_COOKIE_SECRET is missing or empty\n");
    expect(readFileSync(file, "utf8")).toBe(PULLED);
  });

  it("fails without echoing anything when the file cannot be read, and needs a file argument", () => {
    const result = run(join(dir, "does-not-exist.env"), { TARGET: "preview", ...SECRETS });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("preview secrets: failed to update the env file\n");
    const usage = spawnSync(tsx, [script], {
      env: { PATH: process.env.PATH, TARGET: "preview" } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    expect(usage.status).toBe(2);
  });
});

describe("applyFramebriarKeys (the key ring: optional for Preview, runtime-only for Production, #259)", () => {
  const RING = JSON.stringify({
    current: "k1",
    keys: { k1: Buffer.alloc(32, 7).toString("base64") },
  });
  const withMarker = `${PULLED}${FRAMEBRIAR_KEYS_SECRET}="${REDACTION_MARKER}"\n`;

  it("writes a valid ring to a Preview file, and the build's reader sees exactly it", () => {
    const { text, state } = applyFramebriarKeys(PULLED, { [FRAMEBRIAR_KEYS_SECRET]: RING });
    expect(state).toBe("injected");
    expect(dotenv4Parse(text)[FRAMEBRIAR_KEYS_SECRET]).toBe(RING);
    // Everything else is untouched.
    expect(text.startsWith(PULLED.trimEnd())).toBe(true);
  });

  it.each([
    ["not set", undefined],
    ["empty", ""],
    ["blank", "   "],
  ])("when it is %s the file carries none (and the deploy goes on)", (_name, value) => {
    const { text, state } = applyFramebriarKeys(withMarker, { [FRAMEBRIAR_KEYS_SECRET]: value });
    expect(state).toBe("omitted");
    expect(text).not.toContain(FRAMEBRIAR_KEYS_SECRET);
    expect(text).not.toContain("[SENSITIVE]".repeat(2));
    expect(text).toBe(PULLED);
  });

  it.each([
    ["not JSON", "k1:abc"],
    ["a ring with a short key", JSON.stringify({ current: "k1", keys: { k1: "c2hvcnQ=" } })],
    [
      "a value with a newline escape the reader would change",
      JSON.stringify({ current: "k1", keys: { k1: "a\\nb" } }),
    ],
  ])("drops %s instead of failing the deploy", (_name, value) => {
    const { text, state } = applyFramebriarKeys(withMarker, { [FRAMEBRIAR_KEYS_SECRET]: value });
    expect(state).toBe("invalid");
    expect(text).not.toContain(FRAMEBRIAR_KEYS_SECRET);
  });

  it("writes a valid ring for Production too (its build carries feedback)", () => {
    const { text, state } = applyFramebriarKeys(withMarker, { [FRAMEBRIAR_KEYS_SECRET]: RING });
    expect(state).toBe("injected");
    expect(dotenv4Parse(text)[FRAMEBRIAR_KEYS_SECRET]).toBe(RING);
  });

  it("replaces an existing assignment rather than duplicating it, and keeps CRLF files CRLF", () => {
    const crlf = withMarker.replace(/\n/g, "\r\n");
    const { text } = applyFramebriarKeys(crlf, { [FRAMEBRIAR_KEYS_SECRET]: RING });
    expect(text.match(new RegExp(`${FRAMEBRIAR_KEYS_SECRET}=`, "g"))).toHaveLength(1);
    expect(text).toContain("\r\n");
    expect(text.replace(/\r\n/g, "")).not.toMatch(/\n/);
  });

  it("the deploy script reports the state without ever printing the value", () => {
    const dir = mkdtempSync(join(tmpdir(), "inject-keys-"));
    try {
      const file = join(dir, ".env.preview.local");
      writeFileSync(file, PULLED);
      const run = (extra: Record<string, string>) =>
        spawnSync("npx", ["tsx", "scripts/inject-deploy-secrets.ts", file], {
          cwd: process.cwd(),
          env: { ...process.env, TARGET: "preview", ...SECRETS, ...extra },
          encoding: "utf8",
        });
      const injected = run({ [FRAMEBRIAR_KEYS_SECRET]: RING });
      expect(injected.status).toBe(0);
      expect(injected.stdout).toContain(`${FRAMEBRIAR_KEYS_SECRET} injected`);
      expect(injected.stdout + injected.stderr).not.toContain(RING);
      expect(readFileSync(file, "utf8")).toContain(FRAMEBRIAR_KEYS_SECRET);
      writeFileSync(file, PULLED);
      const omitted = run({ [FRAMEBRIAR_KEYS_SECRET]: "" });
      expect(omitted.status).toBe(0);
      expect(omitted.stdout).toContain(`${FRAMEBRIAR_KEYS_SECRET} omitted`);
      expect(readFileSync(file, "utf8")).not.toContain(FRAMEBRIAR_KEYS_SECRET);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
