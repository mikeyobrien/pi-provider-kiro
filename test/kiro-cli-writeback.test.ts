import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveKiroCliCredentials, setBeforeKiroCliWriteForTests } from "../src/kiro-cli.js";
import type { KiroCredentials } from "../src/oauth.js";

// A refresh writes back over the exact session it was refreshed from, as one compare-and-swap. A login or
// refresh by kiro-cli (or another process) that lands first, or in the window between our read and write,
// is newer and must stand.

let tempDir: string | undefined;

afterEach(() => {
  setBeforeKiroCliWriteForTests(undefined);
  vi.unstubAllEnvs();
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

const SOCIAL_KEY = "kirocli:social:token";
const IDC_KEY = "kirocli:odic:token";

/** A scratch HOME whose kiro-cli store holds the given rows; returns helpers to read and rewrite one. */
function seedStore(rows: Record<string, Record<string, unknown>>) {
  tempDir = mkdtempSync(join(tmpdir(), "kiro-cli-cas-"));
  const dataDir =
    process.platform === "darwin"
      ? join(tempDir, "Library", "Application Support", "kiro-cli")
      : join(tempDir, ".local", "share", "kiro-cli");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, "data.sqlite3");
  const seed = new DatabaseSync(dbPath);
  seed.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
  for (const [key, row] of Object.entries(rows)) {
    seed.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(key, JSON.stringify(row));
  }
  seed.close();
  vi.stubEnv("HOME", tempDir);
  const read = (key = SOCIAL_KEY) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const stored = db.prepare("SELECT value FROM auth_kv WHERE key = ?").get(key) as { value: string };
      return JSON.parse(stored.value);
    } finally {
      db.close();
    }
  };
  const rewrite = (next: Record<string, unknown>, key = SOCIAL_KEY) => {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE auth_kv SET value = ? WHERE key = ?").run(JSON.stringify(next), key);
    } finally {
      db.close();
    }
  };
  return { read, rewrite };
}

const googleRefresh: KiroCredentials = {
  refresh: "google-rt-2|desktop",
  access: "google-at-2",
  expires: Date.now() + 3_600_000,
  clientId: "",
  clientSecret: "",
  region: "us-east-1",
  authMethod: "desktop",
  socialProvider: "google",
};
const googleSession = { access_token: "google-at-1", refresh_token: "google-rt-1", provider: "google" };
const githubLogin = { access_token: "github-at", refresh_token: "github-rt", provider: "github" };

describe("saveKiroCliCredentials: a refresh never replaces a newer session", () => {
  it("leaves a newer GitHub login alone when an old Google refresh finishes after it", () => {
    // The Google credential was refreshed from google-rt-1, but the store already holds a GitHub login.
    const { read } = seedStore({ [SOCIAL_KEY]: githubLogin });

    saveKiroCliCredentials(googleRefresh, "google-rt-1|desktop");

    expect(read()).toEqual(githubLogin);
  });

  it("leaves an already-rotated same-provider row alone", () => {
    const rotated = { access_token: "google-at-9", refresh_token: "google-rt-9", provider: "google" };
    const { read } = seedStore({ [SOCIAL_KEY]: rotated });

    saveKiroCliCredentials(googleRefresh, "google-rt-1|desktop");

    expect(read()).toEqual(rotated);
  });

  it("writes a known-provider refresh over its own session", () => {
    const { read } = seedStore({ [SOCIAL_KEY]: googleSession });

    saveKiroCliCredentials(googleRefresh, "google-rt-1|desktop");

    expect(read()).toMatchObject({ access_token: "google-at-2", refresh_token: "google-rt-2", provider: "google" });
  });

  it("keeps a brand-new known-provider sign-in's write (no lineage to check)", () => {
    const { read } = seedStore({ [SOCIAL_KEY]: googleSession });

    saveKiroCliCredentials({
      ...googleRefresh,
      refresh: "github-rt|desktop",
      access: "github-at",
      socialProvider: "github",
    });

    expect(read()).toMatchObject({ access_token: "github-at", refresh_token: "github-rt", provider: "github" });
  });

  it.each([
    ["a known-provider refresh", googleRefresh, "google-rt-1|desktop"],
    ["a providerless refresh", { ...googleRefresh, socialProvider: undefined }, "google-rt-1|desktop"],
    [
      "a brand-new known-provider sign-in",
      { ...googleRefresh, refresh: "new-rt|desktop", access: "new-at" },
      undefined,
    ],
  ] as Array<
    [string, KiroCredentials, string | undefined]
  >)("leaves the row alone when it rotates between the read and the write, for %s", (_label, refreshed, previous) => {
    const { read, rewrite } = seedStore({ [SOCIAL_KEY]: googleSession });
    // kiro-cli logs in with GitHub in the window after this write read the Google row.
    const hook = vi.fn(() => rewrite(githubLogin));
    setBeforeKiroCliWriteForTests(hook);

    saveKiroCliCredentials(refreshed, previous);

    expect(hook).toHaveBeenCalledTimes(1);
    expect(read()).toEqual(githubLogin);
  });

  it("does not write an IdC refresh over a row that rotated between the read and the write", () => {
    const idcRow = { access_token: "idc-at-1", refresh_token: "idc-rt-1", region: "us-east-1" };
    const rotated = { access_token: "idc-at-9", refresh_token: "idc-rt-9", region: "us-east-1" };
    const { read, rewrite } = seedStore({ [IDC_KEY]: idcRow });
    setBeforeKiroCliWriteForTests(() => rewrite(rotated, IDC_KEY));

    saveKiroCliCredentials(
      {
        ...googleRefresh,
        refresh: "idc-rt-2|cid|csec|idc",
        access: "idc-at-2",
        authMethod: "idc",
        socialProvider: undefined,
      },
      "idc-rt-1|cid|csec|idc",
    );

    expect(read(IDC_KEY)).toEqual(rotated);
  });

  it("still writes an IdC refresh over an unchanged row", () => {
    const { read } = seedStore({ [IDC_KEY]: { access_token: "idc-at-1", refresh_token: "idc-rt-1" } });

    saveKiroCliCredentials(
      {
        ...googleRefresh,
        refresh: "idc-rt-2|cid|csec|idc",
        access: "idc-at-2",
        authMethod: "idc",
        socialProvider: undefined,
      },
      "idc-rt-1|cid|csec|idc",
    );

    expect(read(IDC_KEY)).toMatchObject({ access_token: "idc-at-2", refresh_token: "idc-rt-2" });
  });

  // Every auth family: a refresh derived from a session that was ALREADY replaced before this write read the
  // row must not overwrite it (the compare-and-swap would happily swap against the newer row it just read).
  const EXTERNAL_KEY = "kirocli:external-idp:token";
  const families: Array<[string, string, KiroCredentials, string]> = [
    ["desktop", SOCIAL_KEY, googleRefresh, "old-rt|desktop"],
    [
      "IAM Identity Center",
      IDC_KEY,
      { ...googleRefresh, refresh: "old-rt-2|cid|csec|idc", authMethod: "idc", socialProvider: undefined },
      "old-rt|cid|csec|idc",
    ],
    [
      "external IdP",
      EXTERNAL_KEY,
      {
        ...googleRefresh,
        refresh: "old-rt-2|cid|https://idp.example/token|external-idp",
        authMethod: "external-idp",
        socialProvider: undefined,
      },
      "old-rt|cid|https://idp.example/token|external-idp",
    ],
  ];

  it.each(families)("%s: leaves a newer session stored before the read alone", (_label, key, refreshed, previous) => {
    const newer = { access_token: "new-at", refresh_token: "new-rt", provider: "github" };
    const { read } = seedStore({ [key]: newer });

    saveKiroCliCredentials(refreshed, previous);

    expect(read(key)).toEqual(newer);
  });

  it.each(families)("%s: leaves a session that rotates after the read alone", (_label, key, refreshed, previous) => {
    const own = { access_token: "old-at", refresh_token: "old-rt", provider: "google" };
    const newer = { access_token: "new-at", refresh_token: "new-rt", provider: "github" };
    const { read, rewrite } = seedStore({ [key]: own });
    const hook = vi.fn(() => rewrite(newer, key));
    setBeforeKiroCliWriteForTests(hook);

    saveKiroCliCredentials(refreshed, previous);

    expect(hook).toHaveBeenCalledTimes(1);
    expect(read(key)).toEqual(newer);
  });

  it.each(families)("%s: writes a refresh over its own session", (_label, key, refreshed, previous) => {
    const { read } = seedStore({ [key]: { access_token: "old-at", refresh_token: "old-rt", provider: "google" } });

    saveKiroCliCredentials(refreshed, previous);

    expect(read(key)).toMatchObject({ access_token: refreshed.access, refresh_token: refreshed.refresh.split("|")[0] });
  });

  it("does not take a row's refresh lineage from a polluted Object.prototype", () => {
    // The stored row has no refresh token of its own; an inherited one must not make it look like ours.
    const { read } = seedStore({ [IDC_KEY]: { access_token: "other-at" } });
    Object.defineProperty(Object.prototype, "refresh_token", { value: "old-rt", configurable: true, writable: true });
    try {
      saveKiroCliCredentials(families[1]?.[2] as KiroCredentials, "old-rt|cid|csec|idc");
    } finally {
      delete (Object.prototype as Record<string, unknown>).refresh_token;
    }
    expect(read(IDC_KEY)).toEqual({ access_token: "other-at" });
  });
});
