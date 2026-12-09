import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getKiroIdeCredentials } from "../src/kiro-ide.js";

// test/setup.ts points HOME at a per-file temporary directory.
const cacheDir = join(homedir(), ".aws", "sso", "cache");

afterEach(() => {
  rmSync(cacheDir, { recursive: true, force: true });
});

describe("getKiroIdeCredentials", () => {
  // Issue #180: the region lands in Kiro and OIDC hostnames.
  it("lower-cases and trims a mis-cased token region", () => {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "kiro-auth-token.json"),
      JSON.stringify({
        accessToken: "ide-access",
        refreshToken: "ide-refresh",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        region: "Eu-West-1 ",
      }),
    );

    expect(getKiroIdeCredentials()?.region).toBe("eu-west-1");
  });
});

// The Kiro IDE's token file feeds the memory client's credential too: only what the file itself says is read.

let home: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

async function readWith(token: unknown, polluted: Record<string, unknown>) {
  home = mkdtempSync(join(tmpdir(), "kiro-ide-"));
  const cache = join(home, ".aws", "sso", "cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "kiro-auth-token.json"), JSON.stringify(token));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.resetModules();
  const { getKiroIdeCredentials: read } = await import("../src/kiro-ide.js");
  for (const [key, value] of Object.entries(polluted)) {
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
  }
  try {
    return read();
  } finally {
    for (const key of Object.keys(polluted)) delete (Object.prototype as Record<string, unknown>)[key];
  }
}

describe("getKiroIdeCredentials own-field reads", () => {
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

  it("reads the IDE's own token", async () => {
    const credential = await readWith({ accessToken: "at", refreshToken: "rt", expiresAt }, {});
    expect(credential).toMatchObject({ access: "at", authMethod: "idc" });
  });

  it("never takes the token from a polluted Object.prototype", async () => {
    expect(await readWith({ expiresAt }, { accessToken: "forged", refreshToken: "forged" })).toBeUndefined();
  });

  it("never takes the region from a polluted Object.prototype", async () => {
    const credential = await readWith({ accessToken: "at", refreshToken: "rt", expiresAt }, { region: "forged-1" });
    expect(credential?.region).toBe("us-east-1");
  });
});
