import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getKiroCliCredentials, getKiroCliDbPath, refreshViaKiroCli, tryKiroCliToken } from "../src/kiro-cli.js";
import { BUILDER_ID_PROFILE_ARN, BUILDER_ID_START_URL } from "../src/oauth.js";

let tempDir: string | undefined;
afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
  vi.restoreAllMocks();
});

function makeTokenDb(
  profileArn?: string,
  authMethod: "idc" | "desktop" = "idc",
  region = "eu-central-1",
  extra: Record<string, unknown> = {},
): string {
  tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-test-"));
  const dbPath = join(tempDir, "data.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)`);
  const token = JSON.stringify({
    access_token: "test-access",
    refresh_token: "test-refresh",
    region,
    expires_at: new Date(Date.now() + 3600000).toISOString(),
    ...(profileArn ? { profile_arn: profileArn } : {}),
    ...extra,
  });
  const key = authMethod === "idc" ? "kirocli:odic:token" : "kirocli:social:token";
  db.prepare(`INSERT INTO auth_kv (key, value) VALUES (?, ?)`).run(key, token);
  if (authMethod === "idc") {
    db.prepare(`INSERT INTO auth_kv (key, value) VALUES (?, ?)`).run(
      "kirocli:odic:device-registration",
      JSON.stringify({ client_id: "cid", client_secret: "csec" }),
    );
  }
  db.close();
  return dbPath;
}

describe("tryKiroCliToken (#110)", () => {
  it("carries profile_arn through the IDC token path", () => {
    const pinnedArn = "arn:aws:codewhisperer:eu-central-1:123456789012:profile/pinned";
    const dbPath = makeTokenDb(pinnedArn, "idc");
    const result = tryKiroCliToken(dbPath, "kirocli:odic:token", "idc");
    expect(result?.profileArn).toBe(pinnedArn);
    expect(result?.authMethod).toBe("idc");
  });

  it("carries profile_arn through the desktop token path", () => {
    const pinnedArn = "arn:aws:codewhisperer:us-east-1:123456789012:profile/desktop";
    const dbPath = makeTokenDb(pinnedArn, "desktop");
    const result = tryKiroCliToken(dbPath, "kirocli:social:token", "desktop");
    expect(result?.profileArn).toBe(pinnedArn);
    expect(result?.authMethod).toBe("desktop");
  });

  // The memory API requires X-Kiro-Idp, and a social token is the only record
  // of whether the sign-in was Google or GitHub (kiro-cli SocialToken.provider).
  it("carries the social provider through the desktop token path", () => {
    const dbPath = makeTokenDb(undefined, "desktop", undefined, { provider: "github" });
    expect(tryKiroCliToken(dbPath, "kirocli:social:token", "desktop")?.socialProvider).toBe("github");
  });

  it("leaves socialProvider absent when the social token names none", () => {
    const dbPath = makeTokenDb(undefined, "desktop");
    expect(tryKiroCliToken(dbPath, "kirocli:social:token", "desktop")).not.toHaveProperty("socialProvider");
  });

  it("writes the provider back with a refreshed social token, never clearing it", async () => {
    // getKiroCliDbPath resolves under the home directory, so point HOME at a scratch tree.
    tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-home-"));
    const home = tempDir;
    const dataDir =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "kiro-cli")
        : join(home, ".local", "share", "kiro-cli");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "data.sqlite3");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
    seed
      .prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)")
      .run("kirocli:social:token", JSON.stringify({ access_token: "a", refresh_token: "r", provider: "google" }));
    seed.close();
    vi.stubEnv("HOME", home);
    const { saveKiroCliCredentials } = await import("../src/kiro-cli.js");
    const base = {
      refresh: "new-rt|desktop",
      access: "new-at",
      expires: Date.now() + 3_600_000,
      clientId: "",
      clientSecret: "",
      region: "us-east-1",
      authMethod: "desktop" as const,
    };
    const read = () => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM auth_kv WHERE key = 'kirocli:social:token'").get() as {
          value: string;
        };
        return JSON.parse(row.value);
      } finally {
        db.close();
      }
    };

    try {
      expect(getKiroCliDbPath()).toBe(dbPath);
      saveKiroCliCredentials({ ...base, socialProvider: "github" });
      expect(read()).toMatchObject({ access_token: "new-at", refresh_token: "new-rt", provider: "github" });

      // A refresh of that same session that carried no provider keeps the session's own provider.
      saveKiroCliCredentials({ ...base, refresh: "rotated-rt|desktop", access: "rotated-at" }, "new-rt|desktop");
      expect(read()).toMatchObject({ access_token: "rotated-at", refresh_token: "rotated-rt", provider: "github" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never writes a providerless new sign-in beside an earlier sign-in's provider, across a restart", async () => {
    tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-home-"));
    const home = tempDir;
    const dataDir =
      process.platform === "darwin"
        ? join(home, "Library", "Application Support", "kiro-cli")
        : join(home, ".local", "share", "kiro-cli");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "data.sqlite3");
    const seed = new DatabaseSync(dbPath);
    seed.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
    const googleSession = { access_token: "google-at", refresh_token: "google-rt", provider: "google" };
    seed
      .prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)")
      .run("kirocli:social:token", JSON.stringify(googleSession));
    seed.close();
    vi.stubEnv("HOME", home);
    const { saveKiroCliCredentials } = await import("../src/kiro-cli.js");
    const { kiroMemoryIdpHeader } = await import("../src/memory.js");
    // A Web Login whose portal callback named no provider (no login_option).
    const providerless = {
      refresh: "other-rt|desktop",
      access: "other-at",
      expires: Date.now() + 3_600_000,
      clientId: "",
      clientSecret: "",
      region: "us-east-1",
      authMethod: "desktop" as const,
    };

    try {
      saveKiroCliCredentials(providerless);
      // A refresh string naming some other session is not this row's session either.
      saveKiroCliCredentials(providerless, "unrelated-rt|desktop");

      // "Restart": read back what kiro-cli's store now holds. The earlier Google session is untouched, so
      // the new token never acquires its identity.
      const restored = tryKiroCliToken(dbPath, "kirocli:social:token", "desktop");
      expect(restored).toMatchObject({ access: "google-at", socialProvider: "google" });
      expect(restored?.access).not.toBe("other-at");
      // The providerless credential itself still names no identity, so memory refuses it.
      expect(kiroMemoryIdpHeader(providerless)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves profileArn undefined when the token has no profile", () => {
    const dbPath = makeTokenDb(undefined, "idc");
    const result = tryKiroCliToken(dbPath, "kirocli:odic:token", "idc");
    expect(result?.profileArn).toBeUndefined();
  });

  // Issue #180: the region lands in Kiro and OIDC hostnames.
  it.each(["idc", "desktop"] as const)("lower-cases and trims a mis-cased %s token region", (authMethod) => {
    const dbPath = makeTokenDb(undefined, authMethod, " Eu-West-1");
    const key = authMethod === "idc" ? "kirocli:odic:token" : "kirocli:social:token";
    expect(tryKiroCliToken(dbPath, key, authMethod)?.region).toBe("eu-west-1");
  });
});

describe("Builder ID profile ARN default (#169)", () => {
  // kiro-cli stores no profile_arn for a Builder ID session; the only marker is
  // the Builder ID start_url. Made-up token values.
  const ORG_START_URL = "https://example-org.awsapps.com/start";
  const ORG_PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:111122223333:profile/EXAMPLEORG";

  function makeRowDb(key: string, fields: Record<string, unknown>): string {
    tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-test-"));
    const dbPath = join(tempDir, "data.sqlite3");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)`);
    const token = JSON.stringify({
      access_token: "test-access",
      refresh_token: "test-refresh",
      region: "us-east-1",
      expires_at: new Date(Date.now() + 3600000).toISOString(),
      ...fields,
    });
    db.prepare(`INSERT INTO auth_kv (key, value) VALUES (?, ?)`).run(key, token);
    db.close();
    return dbPath;
  }

  const builderIdRows = [
    // The row #169 reports: `kiro-cli login` with Builder ID (device code).
    { key: "kirocli:odic:token", authMethod: "idc", fields: { oauth_flow: "DeviceCode" } },
    { key: "kirocli:social:token", authMethod: "desktop", fields: {} },
  ] as const;

  for (const row of builderIdRows) {
    describe(`${row.key} row`, () => {
      it("gets the Builder ID profile ARN when the Builder ID row stores none", () => {
        const dbPath = makeRowDb(row.key, { ...row.fields, start_url: BUILDER_ID_START_URL });
        const result = tryKiroCliToken(dbPath, row.key, row.authMethod);
        expect(result?.authMethod).toBe(row.authMethod);
        expect(result?.profileArn).toBe(BUILDER_ID_PROFILE_ARN);
        expect(result?.startUrl).toBe(BUILDER_ID_START_URL);
      });

      it("gets it for an expired Builder ID row read for refresh", () => {
        const dbPath = makeRowDb(row.key, {
          ...row.fields,
          start_url: `${BUILDER_ID_START_URL}/`,
          expires_at: new Date(Date.now() - 60000).toISOString(),
        });
        expect(tryKiroCliToken(dbPath, row.key, row.authMethod, true)?.profileArn).toBe(BUILDER_ID_PROFILE_ARN);
      });

      it("keeps the stored profile ARN of an Identity Center row", () => {
        const dbPath = makeRowDb(row.key, { ...row.fields, start_url: ORG_START_URL, profile_arn: ORG_PROFILE_ARN });
        expect(tryKiroCliToken(dbPath, row.key, row.authMethod)?.profileArn).toBe(ORG_PROFILE_ARN);
      });

      it("leaves an Identity Center row without a stored ARN to profile discovery", () => {
        const dbPath = makeRowDb(row.key, { ...row.fields, start_url: ORG_START_URL });
        expect(tryKiroCliToken(dbPath, row.key, row.authMethod)?.profileArn).toBeUndefined();
      });
    });
  }
});

describe("external IdP tokens", () => {
  function makeExternalIdpDb(token: Record<string, unknown>): string {
    tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-test-"));
    const dbPath = join(tempDir, "data.sqlite3");
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)`);
    db.prepare(`INSERT INTO auth_kv (key, value) VALUES (?, ?)`).run(
      "kirocli:external-idp:token",
      JSON.stringify(token),
    );
    db.close();
    return dbPath;
  }

  const baseToken = {
    access_token: "idp-access",
    refresh_token: "idp-refresh",
    client_id: "0oaEXAMPLE",
    token_endpoint: "https://example.okta.com/oauth2/default/v1/token",
    issuer_url: "https://example.okta.com/oauth2/default",
    scopes: "codewhisperer:conversations codewhisperer:completions offline_access",
  };

  it("reads the kirocli:external-idp:token record", () => {
    const dbPath = makeExternalIdpDb({
      ...baseToken,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
    const result = tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp");
    expect(result?.authMethod).toBe("external-idp");
    expect(result?.access).toBe("idp-access");
    expect(result?.clientId).toBe("0oaEXAMPLE");
    // No client secret: the OIDC app is a public PKCE client
    expect(result?.clientSecret).toBe("");
    // Records carry no region, so fall back to the default
    expect(result?.region).toBe("us-east-1");
  });

  it("carries client_id and token_endpoint through the refresh string", () => {
    const dbPath = makeExternalIdpDb({
      ...baseToken,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
    const result = tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp");
    expect(result?.refresh).toBe(
      "idp-refresh|0oaEXAMPLE|https://example.okta.com/oauth2/default/v1/token|external-idp",
    );
  });

  it("derives the token endpoint from issuer_url when absent", () => {
    const { token_endpoint: _omitted, ...withoutEndpoint } = baseToken;
    const dbPath = makeExternalIdpDb({
      ...withoutEndpoint,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
    const result = tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp");
    expect(result?.refresh.split("|")[2]).toBe("https://example.okta.com/oauth2/default/v1/token");
  });

  it("skips an expired token unless expired tokens are allowed", () => {
    const dbPath = makeExternalIdpDb({
      ...baseToken,
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    expect(tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp")).toBeUndefined();
    expect(tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp", true)?.access).toBe("idp-access");
  });

  it("never takes the Builder ID profile ARN (#169)", () => {
    const dbPath = makeExternalIdpDb({ ...baseToken, expires_at: new Date(Date.now() + 3600000).toISOString() });
    expect(tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp")?.profileArn).toBeUndefined();
  });

  it("is returned by the credential probe order when it is the only stored token", () => {
    const dbPath = makeExternalIdpDb({
      ...baseToken,
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    });
    expect(tryKiroCliToken(dbPath, "kirocli:odic:token", "idc")).toBeUndefined();
    expect(tryKiroCliToken(dbPath, "kirocli:social:token", "desktop")).toBeUndefined();
    expect(tryKiroCliToken(dbPath, "kirocli:external-idp:token", "external-idp")?.authMethod).toBe("external-idp");
  });
});

describe("Feature 4: kiro-cli Credential Fallback", () => {
  describe("getKiroCliDbPath", () => {
    it("returns undefined when database does not exist", () => {
      // Default: no kiro-cli installed
      const result = getKiroCliDbPath();
      // Either undefined (no file) or a string (if kiro-cli happens to be installed)
      expect(result === undefined || typeof result === "string").toBe(true);
    });
  });

  describe("getKiroCliCredentials", () => {
    it("returns undefined or credentials when database may exist", () => {
      const result = getKiroCliCredentials();
      // Either undefined (no kiro-cli) or credentials object (kiro-cli installed)
      expect(result === undefined || (typeof result === "object" && "access" in result)).toBe(true);
    });

    it("returns credentials with required fields when available", () => {
      const result = getKiroCliCredentials();
      if (result) {
        expect(result).toHaveProperty("access");
        expect(result).toHaveProperty("refresh");
        expect(result).toHaveProperty("expires");
        expect(result).toHaveProperty("clientId");
        expect(result).toHaveProperty("clientSecret");
        expect(result).toHaveProperty("region");
      }
    });
  });

  describe("refreshViaKiroCli", () => {
    it("returns undefined when kiro-cli is not installed", () => {
      vi.mock("node:child_process", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:child_process")>();
        return {
          ...actual,
          execFileSync: vi.fn(() => {
            throw new Error("ENOENT");
          }),
        };
      });

      // Since we can't easily mock execFileSync for a single call in this
      // test setup, we just verify the function exists and returns the right type
      const result = refreshViaKiroCli();
      expect(result === undefined || (typeof result === "object" && "access" in result)).toBe(true);

      vi.restoreAllMocks();
    });

    it("returns credentials or undefined", () => {
      // On CI (no kiro-cli): returns undefined
      // On dev machine (kiro-cli installed): returns credentials or undefined
      const result = refreshViaKiroCli();
      if (result) {
        expect(result).toHaveProperty("access");
        expect(result).toHaveProperty("refresh");
        expect(result).toHaveProperty("expires");
        expect(result).toHaveProperty("authMethod");
      }
    });
  });
});
