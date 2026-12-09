// ABOUTME: Reads and writes credentials from the kiro-cli SQLite database.
// ABOUTME: Provides fallback auth and write-back to keep kiro-cli in sync after refresh.

import { execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { formatSafeError } from "./debug.js";
import { normalizeRegion } from "./endpoints.js";
import { builderIdProfileArn, type KiroAuthMethod, type KiroCredentials } from "./oauth.js";

const require = createRequire(import.meta.url);

/** kiro-cli's secret-store key for an enterprise external IdP (OIDC) session. */
const EXTERNAL_IDP_TOKEN_KEY = "kirocli:external-idp:token";

export function getKiroCliDbPath(): string | undefined {
  const p = platform();
  let dbPath: string;
  if (p === "win32")
    dbPath = join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "kiro-cli", "data.sqlite3");
  else if (p === "darwin") dbPath = join(homedir(), "Library", "Application Support", "kiro-cli", "data.sqlite3");
  else dbPath = join(homedir(), ".local", "share", "kiro-cli", "data.sqlite3");
  return existsSync(dbPath) ? dbPath : undefined;
}

function getNodeSqlite(): typeof import("node:sqlite") | undefined {
  try {
    return require("node:sqlite") as typeof import("node:sqlite");
  } catch {
    return undefined;
  }
}

function queryKiroCliDb(dbPath: string, sql: string): string | undefined {
  const sqlite = getNodeSqlite();
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db.prepare(sql).all() as unknown[];
        const result = JSON.stringify(rows);
        return result === "[]" ? undefined : result;
      } finally {
        db.close();
      }
    } catch {
      // Fall through to sqlite3 CLI fallback
    }
  }

  try {
    const result = execSync(`sqlite3 -json "${dbPath}" "${sql}"`, {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    return result || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Replace one auth_kv row's value only if it still holds exactly `expected`, the
 * value this write was computed from, and report whether it did. One
 * `UPDATE ... WHERE key = ? AND value = ?` is atomic, so a login or refresh by
 * kiro-cli (or another pi process) landing between our read and this write
 * turns the write into a no-op rather than being overwritten by a token derived
 * from the older row.
 */
function compareAndSwapKiroCliRow(dbPath: string, key: string, expected: string, next: string): boolean {
  const sqlite = getNodeSqlite();
  if (sqlite) {
    try {
      const db = new sqlite.DatabaseSync(dbPath);
      try {
        const result = db.prepare("UPDATE auth_kv SET value = ? WHERE key = ? AND value = ?").run(next, key, expected);
        return Number(result.changes) === 1;
      } finally {
        db.close();
      }
    } catch {
      // Fall through to sqlite3 CLI fallback
    }
  }

  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  try {
    const output = execSync(`sqlite3 "${dbPath}"`, {
      input: `UPDATE auth_kv SET value = ${quote(next)} WHERE key = ${quote(key)} AND value = ${quote(expected)};\nSELECT changes();\n`,
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return output.trim() === "1";
  } catch {
    return false;
  }
}

/**
 * Parse a stored JSON object as a null-prototype copy of its OWN members. A token
 * row's fields name the session (its tokens, provider, profile and refresh
 * lineage); one inherited from a polluted Object.prototype is not in the row and
 * must read as absent. Anything but a JSON object is undefined.
 */
function parseOwnRecord(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== "string") return undefined;
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.assign(Object.create(null), value) as Record<string, unknown>;
}

/** The `value` column of the first row of a query answer, read own-only. */
function firstRowValue(result: string): unknown {
  const rows: unknown = JSON.parse(result);
  const row: unknown = Array.isArray(rows) ? rows[0] : undefined;
  return row && typeof row === "object" && Object.hasOwn(row, "value") ? (row as { value: unknown }).value : undefined;
}

/** Runs between reading a token row and writing it back. Tests only: it lets a test rotate the row in that window. */
let beforeKiroCliWriteForTests: ((key: string) => void) | undefined;

export function setBeforeKiroCliWriteForTests(hook: ((key: string) => void) | undefined): void {
  beforeKiroCliWriteForTests = hook;
}

export function getKiroCliCredentials(): KiroCredentials | undefined {
  const dbPath = getKiroCliDbPath();
  if (!dbPath) return undefined;
  try {
    // Try IDC token first (preferred — has clientId/clientSecret for refresh)
    const idcCreds = tryKiroCliToken(dbPath, "kirocli:odic:token", "idc");
    if (idcCreds) return idcCreds;

    // Fall back to desktop/social token
    const desktopCreds = tryKiroCliToken(dbPath, "kirocli:social:token", "desktop");
    if (desktopCreds) return desktopCreds;

    // Enterprise external IdP (OIDC) login — refreshed against the customer's
    // own token endpoint rather than AWS SSO
    const externalIdpCreds = tryKiroCliToken(dbPath, EXTERNAL_IDP_TOKEN_KEY, "external-idp");
    if (externalIdpCreds) return externalIdpCreds;

    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Like getKiroCliCredentials but returns credentials even when the access token
 * is expired, as long as a refresh token exists. Used to attempt a token refresh
 * before falling back to the full device code login flow.
 */
export function getKiroCliCredentialsAllowExpired(): KiroCredentials | undefined {
  const dbPath = getKiroCliDbPath();
  if (!dbPath) return undefined;
  try {
    const idcCreds = tryKiroCliToken(dbPath, "kirocli:odic:token", "idc", true);
    if (idcCreds) return idcCreds;

    const desktopCreds = tryKiroCliToken(dbPath, "kirocli:social:token", "desktop", true);
    if (desktopCreds) return desktopCreds;

    const externalIdpCreds = tryKiroCliToken(dbPath, EXTERNAL_IDP_TOKEN_KEY, "external-idp", true);
    if (externalIdpCreds) return externalIdpCreds;

    return undefined;
  } catch {
    return undefined;
  }
}

function tryKiroCliToken(
  dbPath: string,
  tokenKey: string,
  authMethod: KiroAuthMethod,
  allowExpired = false,
): KiroCredentials | undefined {
  const tokenResult = queryKiroCliDb(dbPath, `SELECT value FROM auth_kv WHERE key = '${tokenKey}'`);
  if (!tokenResult) return undefined;
  // Own members only: a field inherited from a polluted Object.prototype is not part of the stored session.
  // biome-ignore lint/suspicious/noExplicitAny: kiro-cli's row schema varies by token kind; fields are checked as read.
  const tokenData = parseOwnRecord(firstRowValue(tokenResult)) as any;
  if (!tokenData) return undefined;
  if (!tokenData.access_token || !tokenData.refresh_token) return undefined;
  let expiresAt = Date.now() + 3600000;
  if (tokenData.expires_at) expiresAt = new Date(tokenData.expires_at).getTime();
  if (!allowExpired && Date.now() >= expiresAt - 2 * 60 * 1000) return undefined;
  const region = normalizeRegion(tokenData.region) ?? "us-east-1";
  // Every row type resolves its account the same way. kiro-cli stores no
  // profile ARN for a Builder ID session, so it takes the fixed Builder ID one;
  // a stored ARN always wins (#169).
  const startUrl: string | undefined = typeof tokenData.start_url === "string" ? tokenData.start_url : undefined;
  const profileArn: string | undefined = tokenData.profile_arn || tokenData.profileArn || builderIdProfileArn(startUrl);

  if (authMethod === "desktop") {
    return {
      refresh: `${tokenData.refresh_token}|desktop`,
      access: tokenData.access_token,
      expires: expiresAt,
      clientId: "",
      clientSecret: "",
      region,
      authMethod: "desktop",
      profileArn,
      startUrl,
      ...(typeof tokenData.provider === "string" && tokenData.provider ? { socialProvider: tokenData.provider } : {}),
    };
  }

  // External IdP — the customer's own OIDC app. It is a public PKCE client, so
  // there is no client secret; carry the token endpoint through the refresh
  // string because it is per-tenant and not derivable from a region.
  if (authMethod === "external-idp") {
    const idpClientId = tokenData.client_id || tokenData.clientId || "";
    const issuerUrl: string = tokenData.issuer_url || "";
    const tokenEndpoint =
      tokenData.token_endpoint ||
      tokenData.tokenEndpoint ||
      (issuerUrl ? `${issuerUrl.replace(/\/+$/, "")}/v1/token` : "");
    return {
      refresh: `${tokenData.refresh_token}|${idpClientId}|${tokenEndpoint}|external-idp`,
      access: tokenData.access_token,
      expires: expiresAt,
      clientId: idpClientId,
      clientSecret: "",
      region,
      authMethod: "external-idp",
      profileArn,
      startUrl,
    };
  }

  // IDC — need device registration credentials for refresh
  let clientId = "";
  let clientSecret = "";
  // Match the device-registration key to the same prefix as the token key
  const keyPrefix = tokenKey.split(":")[0]; // "kirocli" or "codewhisperer"
  const deviceResult = queryKiroCliDb(
    dbPath,
    `SELECT value FROM auth_kv WHERE key = '${keyPrefix}:odic:device-registration'`,
  );
  if (deviceResult) {
    try {
      // biome-ignore lint/suspicious/noExplicitAny: device registration fields are checked as read.
      const d = parseOwnRecord(firstRowValue(deviceResult)) as any;
      clientId = d?.client_id || d?.clientId || "";
      clientSecret = d?.client_secret || d?.clientSecret || "";
    } catch {}
  }
  return {
    refresh: `${tokenData.refresh_token}|${clientId}|${clientSecret}|idc`,
    access: tokenData.access_token,
    expires: expiresAt,
    clientId,
    clientSecret,
    region,
    authMethod: "idc",
    profileArn,
    startUrl,
  };
}

// Re-export the internal function for use by getKiroCliSocialToken
export { tryKiroCliToken };

/**
 * Get the social token (Google/GitHub) from kiro-cli if available.
 * Returns undefined if no valid social token exists.
 * This is used to prefer social login when the user has logged in that way.
 */
export function getKiroCliSocialToken(): KiroCredentials | undefined {
  const dbPath = getKiroCliDbPath();
  if (!dbPath) return undefined;
  try {
    return tryKiroCliToken(dbPath, "kirocli:social:token", "desktop");
  } catch {
    return undefined;
  }
}

/**
 * Like getKiroCliSocialToken but returns credentials even when the access token
 * is expired, as long as a refresh token exists.
 */
export function getKiroCliSocialTokenAllowExpired(): KiroCredentials | undefined {
  const dbPath = getKiroCliDbPath();
  if (!dbPath) return undefined;
  try {
    return tryKiroCliToken(dbPath, "kirocli:social:token", "desktop", true);
  } catch {
    return undefined;
  }
}

const TOKEN_KEY_BY_AUTH_METHOD: Record<KiroAuthMethod, string[]> = {
  idc: ["kirocli:odic:token", "codewhisperer:odic:token"],
  desktop: ["kirocli:social:token"],
  "external-idp": [EXTERNAL_IDP_TOKEN_KEY],
  apikey: [],
};

/**
 * Write credentials back to kiro-cli's own token row so both clients stay in
 * sync.
 *
 * `previousRefresh` is the refresh string of the credential these were
 * refreshed from, when they were; omit it only for a brand-new sign-in.
 *
 * A refresh, of any auth family (desktop, IAM Identity Center or external IdP),
 * is written only over the session it was refreshed from: the stored row's
 * refresh token must be `previousRefresh`'s. If the row now holds any other
 * session (kiro-cli or another process logged in or refreshed since), it is
 * newer than this refresh and is left alone, whatever provider either names:
 * writing an old Google session's refresh over a new GitHub login, or an old
 * IdC refresh over a newer IdC sign-in, would replace the newer session.
 *
 * For a desktop token the social provider must describe the token stored beside
 * it (it is the identity the memory service is told):
 *
 * - a known provider is written with it;
 * - with no provider, a refresh keeps its own session's stored provider;
 * - a new sign-in that recorded no provider leaves the row as it is. kiro-cli's
 *   SocialToken requires a provider, so the token cannot be written without
 *   one, and writing it beside the old one would hand the new token the
 *   previous sign-in's identity.
 *
 * Every write is a compare-and-swap against the exact row it was computed from,
 * so a rotation between this read and the write also leaves the newer row.
 */
export function saveKiroCliCredentials(creds: KiroCredentials, previousRefresh?: string): void {
  const dbPath = getKiroCliDbPath();
  if (!dbPath) return;

  const rawRefreshToken = creds.refresh.split("|")[0] ?? "";
  // Our expires has a 5-min buffer subtracted; restore approximate actual expiry for kiro-cli
  const expiresAt = new Date(creds.expires + 5 * 60 * 1000).toISOString();
  const tokenKeys = TOKEN_KEY_BY_AUTH_METHOD[creds.authMethod] ?? [];

  const previous = previousRefresh === undefined ? undefined : (previousRefresh.split("|")[0] ?? "");

  for (const key of tokenKeys) {
    const existing = queryKiroCliDb(dbPath, `SELECT value FROM auth_kv WHERE key = '${key}'`);
    if (!existing) continue;

    try {
      const storedValue = firstRowValue(existing);
      if (typeof storedValue !== "string" || !storedValue) continue;
      // Own members only, so a polluted Object.prototype cannot supply the lineage checked below.
      // biome-ignore lint/suspicious/noExplicitAny: kiro-cli's row schema varies by token kind.
      const tokenData = parseOwnRecord(storedValue) as any;
      if (!tokenData) continue;

      // A refresh belongs to the session it was refreshed from, in every auth family. A row holding any
      // other session is a newer login or refresh than this one (possibly another account), and is never
      // replaced by it. The compare-and-swap below closes only a rotation AFTER this read; this closes a
      // refresh derived from a session that was already replaced before it.
      if (previous !== undefined && (!previous || tokenData.refresh_token !== previous)) {
        continue;
      }

      // The social token's provider must describe the token now stored beside it. kiro-cli's
      // SocialToken requires the field, so it is replaced when known and never removed; a token with
      // no provider is written only over the session it was refreshed from (see above).
      if (creds.authMethod === "desktop") {
        const provider = creds.socialProvider?.toLowerCase();
        if (provider === "google" || provider === "github") {
          tokenData.provider = provider;
        } else if (previous === undefined) {
          continue;
        }
      }

      tokenData.access_token = creds.access;
      tokenData.refresh_token = rawRefreshToken;
      tokenData.expires_at = expiresAt;
      // kiro-cli's ExternalIdpToken record has no region/profile_arn fields;
      // don't add keys it never wrote.
      if (creds.authMethod !== "external-idp") {
        if (creds.region) tokenData.region = creds.region;
        if (creds.profileArn) tokenData.profile_arn = creds.profileArn;
      }

      beforeKiroCliWriteForTests?.(key);
      // Write only over the exact row read above. If it changed since, the newer row stands and this
      // credential is not written anywhere (trying the next key would put it in another session's row).
      compareAndSwapKiroCliRow(dbPath, key, storedValue, JSON.stringify(tokenData));
      return;
    } catch {}
  }
}

/**
 * Ask kiro-cli to refresh its own tokens via `kiro-cli debug refresh-auth-token`,
 * then re-read the SQLite DB for fresh credentials.
 *
 * Returns refreshed credentials on success, or undefined if kiro-cli is not
 * installed, the command fails, or the DB still has no valid tokens afterward.
 */
export function refreshViaKiroCli(): KiroCredentials | undefined {
  try {
    execFileSync("kiro-cli", ["debug", "refresh-auth-token"], {
      timeout: 15000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return getKiroCliCredentials();
  } catch (error) {
    console.warn(`[pi-provider-kiro] kiro-cli refresh failed: ${formatSafeError(error)}`);
    return undefined;
  }
}
