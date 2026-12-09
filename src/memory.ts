// ABOUTME: Client for Kiro's cloud memory API on the Kiro web BFF (KiroWebBearerService, Smithy RPCv2 CBOR).
// ABOUTME: Exposes exactly the four bearer-surface operations: PutMemory, GetMemory, DeleteMemory, ListMemoryChanges.

import { cbor } from "@smithy/core/cbor";
import { MEMORY_SERVICE_NAMESPACE, MEMORY_VALIDATION_NAMESPACE } from "./memory-model.js";
import { BUILDER_ID_PROFILE_ARN, isApiKey, type KiroAuthMethod } from "./oauth.js";
import { isExternalIdpAccessToken } from "./token-type.js";

/**
 * Production BFF. Kiro's own clients (kiro-cli `launch.rs`) default here and
 * hand the endpoint to Kiro Agent as `KIRO_MEMORY_SYNC_ENDPOINT`.
 */
export const KIRO_MEMORY_DEFAULT_ENDPOINT = "https://app.kiro.dev";

/** Overrides the BFF endpoint. Must name a trusted Kiro host or the local loopback. */
export const KIRO_MEMORY_ENDPOINT_ENV = "KIRO_MEMORY_ENDPOINT";

/**
 * The partition Kiro Agent keeps every memory in. Memories written here are
 * the ones Kiro's own clients sync; another namespace is a separate partition
 * of the same user's memories that Kiro clients never read.
 */
export const KIRO_MEMORY_DEFAULT_NAMESPACE = "KNOWLEDGE";

/**
 * Hosts the bearer token may be sent to: the production endpoint only. The
 * token is a user credential, so an override from a stray environment variable
 * must not name an arbitrary destination.
 */
const TRUSTED_MEMORY_HOSTS: ReadonlySet<string> = new Set(["app.kiro.dev"]);

const SERVICE_PATH = "/service/KiroWebBearerService/operation/";

/** The memory kinds the service models. Absent on write means SEMANTIC. */
export const KIRO_MEMORY_TYPES = ["SEMANTIC", "USER_PREFERENCE", "SUMMARIZATION"] as const;
export type KiroMemoryType = (typeof KIRO_MEMORY_TYPES)[number];

/** Lifecycle status. Reads return active memories; a deleted memory is retired. */
export type KiroMemoryStatus = "active" | "retired";

export type KiroMemoryOperation = "PutMemory" | "GetMemory" | "DeleteMemory" | "ListMemoryChanges";

/**
 * Bounds from the service's Smithy model. Checked before sending so a bad value
 * fails locally with the field named, instead of a round trip that answers a
 * generic 400.
 */
export const KIRO_MEMORY_LIMITS = Object.freeze({
  idMaxLength: 128,
  namespaceMaxLength: 256,
  contentMaxLength: 65_536,
  textMaxLength: 4_096,
  labelMaxLength: 256,
  scopeMaxLength: 256,
  maxScopes: 50,
  maxMetadataEntries: 50,
  metadataKeyMaxLength: 256,
  metadataValueMaxLength: 4_096,
  retiredReasonMaxLength: 256,
  versionTokenMaxLength: 64,
  paginationTokenMaxLength: 4_096,
  /** ListMemoryChanges page size: the service accepts 100 to 1000 and uses 500 when none is sent. */
  minResultsPerChangePage: 100,
  maxResultsPerChangePage: 1_000,
});

/** A memory as GetMemory returns it. */
export interface KiroMemory {
  memoryId: string;
  namespace: string;
  content: string;
  status: KiroMemoryStatus;
  createdAt: number;
  updatedAt: number;
  title?: string;
  summary?: string;
  /** The service may return a type newer than this client knows, so it is kept as a string. */
  memoryType?: string;
  sessionId?: string;
  scopes?: string[];
  topic?: string;
  metadata?: Record<string, string>;
}

/** A memory as a change listing carries it: no namespace, status, createdAt or sessionId. */
export interface KiroMemoryChangeEntry {
  memoryId: string;
  updatedAt: number;
  content?: string;
  title?: string;
  summary?: string;
  memoryType?: string;
  scopes?: string[];
  topic?: string;
  metadata?: Record<string, string>;
}

export interface KiroMemoryChange {
  type: "ADD" | "UPDATE" | "REMOVE";
  memoryId: string;
  /** updatedAt for ADD/UPDATE, the deletion time for REMOVE. */
  changedAt: number;
  /** Present for ADD/UPDATE, absent for REMOVE. */
  memory?: KiroMemoryChangeEntry;
}

export interface KiroPutMemoryInput {
  content: string;
  /**
   * Stable id. Repeating a put with the same id replaces that memory. Omit to
   * have the service mint one. An id whose memory was deleted cannot be reused
   * (the service answers 409 for it permanently).
   */
  memoryId?: string;
  title?: string;
  summary?: string;
  memoryType?: KiroMemoryType;
  scopes?: readonly string[];
  topic?: string;
  sessionId?: string;
  metadata?: Readonly<Record<string, string>>;
  namespace?: string;
}

export interface KiroListMemoryChangesInput {
  namespace?: string;
  /** The version token the caller holds. Omit for a full listing of every active memory. */
  from?: string;
  /** Target version token, or "latest" (the default). */
  to?: string;
  nextToken?: string;
  maxResults?: number;
}

export interface KiroMemoryChangePage {
  namespace: string;
  from?: string;
  /** Identical on every page of one listing. Keep it as the next `from` once the last page is read. */
  to: string;
  changes: KiroMemoryChange[];
  nextToken?: string;
}

/**
 * What a failed memory call means for the caller. Named for what to do next,
 * mirroring Kiro Agent's `MemoryServiceFailure` with the cases a direct client
 * also meets:
 *
 * - `forbidden`: memory is closed for this user (the `enableRemoteMemorySync`
 *   rollout does not include them, or the account is suspended). Retrying will
 *   not help.
 * - `unauthorized`: the token was rejected or no profile resolved. Refresh the
 *   credential and retry.
 * - `notFound`: the service answered its modeled `ResourceNotFoundException`:
 *   the memory does not exist, or (for a listing) the user has never written a
 *   memory or `to` names a version that does not exist yet.
 * - `gone`: the service answered `MemoryVersionGoneException`: the listing's
 *   version token was pruned. Drop it and list from the start.
 * - `conflict`: the service answered `ConflictException`: the id names a deleted
 *   memory and cannot be reused.
 *
 * Those three kinds carry operation meaning (an empty listing, a dropped
 * cursor, a permanently refused id), so they are reported only for the
 * service's own readable error shape, and only when the operation declares that
 * error at the HTTP status the model binds it to. A bare 404, 409 or 410 from a
 * proxy or a wrong route, a modeled name on another status, or one the
 * operation does not declare (DeleteMemory declares no not-found: it succeeds
 * for a memory that is gone) is `unavailable`, never memory state.
 * - `invalid`: the request itself was rejected, locally or by the service. The
 *   same request gets the same answer.
 * - `throttled`: retry later.
 * - `unavailable`: network failure, server fault, or an answer this client cannot read. Retry later.
 */
export type KiroMemoryErrorKind =
  | "forbidden"
  | "unauthorized"
  | "notFound"
  | "gone"
  | "conflict"
  | "invalid"
  | "throttled"
  | "unavailable";

/**
 * A failed memory call. `message` names the operation, the HTTP status and,
 * when the service named an error its model declares, that error's name. The
 * service's own message is included only when it is
 * one of a few fixed texts this client knows (such as the rollout gate's
 * `enableRemoteMemorySync feature is not enabled for this user`): any other
 * service text may echo the request, so it is left out. The message never
 * carries the bearer token, the profile ARN or memory content.
 *
 * It deliberately has no `cause`: a credential source or transport failure can
 * hold the token, the profile ARN or request data in its message or its own
 * nested causes, and Node prints every nested cause when an error is logged.
 * The underlying failure is summarised by its error name and system error code
 * (e.g. `TypeError`, `ECONNREFUSED`) only.
 */
export class KiroMemoryError extends Error {
  constructor(
    message: string,
    readonly operation: KiroMemoryOperation,
    readonly kind: KiroMemoryErrorKind,
    /** HTTP status, or undefined when no response arrived or the request failed validation locally. */
    readonly status?: number,
    /**
     * The service's modeled error name without its namespace (e.g. `ForbiddenException`), set only when it
     * is an error this operation declares, answered at the status the model binds it to. Never a name the
     * client does not know.
     */
    readonly errorType?: string,
  ) {
    super(message);
    this.name = "KiroMemoryError";
  }
}

/**
 * Read one property of an untrusted value. A getter or proxy trap that throws
 * yields undefined rather than escaping with its own (possibly secret-bearing)
 * error.
 */
function safeGet(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * Error names a caught failure may be described by. A caught value's `name` is
 * caller or library data like any other string, so only these fixed spellings
 * are repeated; any other name is left out, however identifier-like it looks.
 */
const KNOWN_FAILURE_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "AbortError",
  "TimeoutError",
  "NetworkError",
  "SocketError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "KiroMemoryError",
]);

/** System and transport error codes a caught failure may be described by. Any other `code` is left out. */
const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
  "ENOENT",
  "EACCES",
  "EPERM",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
  "UND_ERR_ABORTED",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Describe an untrusted caught value by its error name and system code alone,
 * walking at most a few nested causes. Messages are never read: they are where
 * tokens and request data would appear. Names and codes are repeated only when
 * they are fixed spellings this client knows. Every property read is contained,
 * so a hostile value cannot throw past this.
 */
function failureSummary(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === "object"; depth++) {
    const name = safeGet(current, "name");
    const code = safeGet(current, "code");
    for (const part of [
      typeof name === "string" && KNOWN_FAILURE_NAMES.has(name) ? name : undefined,
      typeof code === "string" && KNOWN_FAILURE_CODES.has(code) ? code : undefined,
    ]) {
      if (part && !parts.includes(part)) parts.push(part);
    }
    current = safeGet(current, "cause");
  }
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/**
 * Service messages that are fixed texts, carry no request data, and tell the
 * caller something the error type alone does not. Any other service message is
 * left out of `KiroMemoryError.message`: a validation or fault message may echo
 * the request, which holds memory content.
 */
const KNOWN_SERVICE_MESSAGES: ReadonlySet<string> = new Set([
  "enableRemoteMemorySync feature is not enabled for this user",
  "Identity provider is required",
  "Invalid identity provider value",
  "Authentication required or profile is invalid.",
]);

/** The credential each memory request is sent with. */
export interface KiroMemoryCredential {
  /**
   * Kiro OAuth access token from a person's sign-in. A `ksk_` API key is refused
   * locally: the memory operations require an identity provider, which an API
   * key does not carry.
   */
  access: string;
  /** Kiro profile ARN. The service resolves the user from it for a person's sign-in. */
  profileArn?: string;
  /** The provider's auth method, used to name the sign-in's identity provider. */
  authMethod?: KiroAuthMethod | string;
  /** IAM Identity Center start URL, distinguishing Builder ID from an organization's IdC. */
  startUrl?: string;
  /**
   * Social sign-in provider for a desktop token (`google` or `github`). The
   * provider's Web Login and kiro-cli's social login both record it; an older
   * desktop credential without it is refused locally.
   */
  socialProvider?: string;
}

export interface KiroMemoryClientOptions {
  /**
   * Returns the credential to send. Called once per request so a refreshed
   * token is picked up. Reject or return undefined when no credential exists.
   */
  getCredential: () => Promise<KiroMemoryCredential | undefined> | KiroMemoryCredential | undefined;
  /** BFF endpoint. Defaults to `$KIRO_MEMORY_ENDPOINT`, then {@link KIRO_MEMORY_DEFAULT_ENDPOINT}. */
  endpoint?: string;
  /** Namespace used when a call names none. Defaults to {@link KIRO_MEMORY_DEFAULT_NAMESPACE}. */
  namespace?: string;
  /** Injected for tests. Defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface KiroMemoryClient {
  readonly endpoint: string;
  readonly namespace: string;
  /** Create a memory, or replace the memory with `input.memoryId`. Resolves to the memory's id. */
  put(input: KiroPutMemoryInput, signal?: AbortSignal): Promise<{ memoryId: string }>;
  /** Read one active memory with its content. Rejects with kind `notFound` when absent or deleted. */
  get(memoryId: string, options?: { namespace?: string; signal?: AbortSignal }): Promise<KiroMemory>;
  /**
   * Delete (retire) a memory. The service answers success for a memory that is already deleted or never
   * existed, so that also resolves; any error answer rejects.
   */
  delete(
    memoryId: string,
    options?: { namespace?: string; retiredReason?: string; signal?: AbortSignal },
  ): Promise<void>;
  /** One page of the change stream. */
  listChanges(input?: KiroListMemoryChangesInput, signal?: AbortSignal): Promise<KiroMemoryChangePage>;
  /**
   * Every active memory in the namespace, by paging a full change listing.
   * Returns an empty list when the user has never written a memory. `version`
   * is the listing's `to`, usable as `from` for a later incremental listing.
   */
  listAll(options?: { namespace?: string; signal?: AbortSignal }): Promise<{
    memories: KiroMemoryChangeEntry[];
    version?: string;
  }>;
}

/**
 * Resolve and vet the BFF endpoint: https to a trusted Kiro host, or http(s)
 * to the local loopback. Throws a `KiroMemoryError` of kind `invalid` for
 * anything else, naming only the scheme and host so a credential-bearing URL
 * is never echoed.
 */
export function resolveKiroMemoryEndpoint(explicit?: string): string {
  // A JavaScript caller can pass any value; only a string (or nothing) names an endpoint.
  if (explicit !== undefined && typeof explicit !== "string") {
    throw new KiroMemoryError("Kiro memory endpoint must be a string URL", "PutMemory", "invalid");
  }
  const raw = (explicit ?? process.env[KIRO_MEMORY_ENDPOINT_ENV])?.trim() || KIRO_MEMORY_DEFAULT_ENDPOINT;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KiroMemoryError("Kiro memory endpoint is not a valid URL", "PutMemory", "invalid");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  const allowed =
    (url.protocol === "https:" && (loopback || TRUSTED_MEMORY_HOSTS.has(url.hostname))) ||
    (url.protocol === "http:" && loopback);
  if (!allowed) {
    throw new KiroMemoryError(
      `Kiro memory endpoint ${url.protocol}//${url.hostname} is not a trusted Kiro host or the local loopback`,
      "PutMemory",
      "invalid",
    );
  }
  return url.origin;
}

/**
 * The `X-Kiro-Idp` value for a person's sign-in, from the BFF's allowlist
 * (Google | Github | BuilderId | AWSIdC | ExternalOIDC). Every memory operation
 * requires it (the service answers 401 "Identity provider is required" without
 * it), so a credential whose provider cannot be named yields undefined and the
 * call is refused locally rather than sent. That includes an API key, which has
 * no identity provider. Any IAM Identity Center sign-in other than Builder ID
 * declares `AWSIdC`; the BFF answers 400 to values outside its allowlist.
 */
export function kiroMemoryIdpHeader(credential: KiroMemoryCredential): string | undefined {
  // Exported, so the argument is caller data: read it through a contained copy, never its own getters.
  const snapshot = snapshotCredential(credential);
  if (!snapshot.ok) return undefined;
  const identity = identityOf(snapshot.credential);
  return identity.ok ? identity.idp : undefined;
}

/** The auth methods a credential may name. Any other value is refused, never read as "absent". */
const AUTH_METHODS: ReadonlySet<string> = new Set<KiroAuthMethod>(["idc", "desktop", "external-idp", "apikey"]);

/** Social providers a desktop credential may name, as kiro-cli spells them, mapped to their `X-Kiro-Idp` value. */
const SOCIAL_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ["google", "Google"],
  ["github", "Github"],
]);

const BUILDER_ID_START_URL = "https://view.awsapps.com/start";

type CredentialSnapshot = { ok: true; credential: KiroMemoryCredential } | { ok: false; reason: string };

/**
 * A value sent as an HTTP header (the bearer token, the profile ARN): visible
 * ASCII only. Whitespace would be trimmed by fetch (sending a different value
 * than the one checked), a control character would split the header, and a
 * non-ASCII character is not a header byte.
 */
const HEADER_VALUE = /^[!-~]+$/;

/**
 * Copy the credential fields this client uses into a fresh object with no
 * prototype. Only the credential's OWN fields are read: a field inherited from
 * a custom prototype, or from a polluted Object.prototype, is not part of the
 * credential the caller built, and reading it would let unrelated code choose
 * the identity provider or profile a token is sent under. Every read is
 * contained, so a proxy or throwing getter cannot escape.
 *
 * A field the caller supplied with the wrong type is refused rather than read
 * as absent: an absent `authMethod` means IAM Identity Center, so turning
 * `authMethod: 7` into "absent" would send the token under an identity
 * provider nobody named. A blank token is no token. A blank profile ARN or
 * start URL is none, as the service treats a blank profile ARN; one that is not
 * a clean header value is refused.
 */
function snapshotCredential(raw: unknown): CredentialSnapshot {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "has no Kiro credential; log in first" };
  const fields: Record<string, string | undefined> = Object.create(null);
  for (const key of ["access", "profileArn", "authMethod", "startUrl", "socialProvider"] as const) {
    let value: unknown;
    try {
      value = Object.hasOwn(raw, key) ? (raw as Record<string, unknown>)[key] : undefined;
    } catch {
      return { ok: false, reason: `cannot read the credential's ${key}` };
    }
    if (value !== undefined && typeof value !== "string") {
      return { ok: false, reason: `was given a credential whose ${key} is not a string` };
    }
    fields[key] = value;
  }
  const { access, authMethod, socialProvider } = fields;
  if (access === undefined || access.trim() === "") {
    return { ok: false, reason: "has no Kiro credential; log in first" };
  }
  if (!HEADER_VALUE.test(access)) return { ok: false, reason: "was given a malformed access token" };
  const profileArn = fields.profileArn?.trim() ? fields.profileArn : undefined;
  if (profileArn !== undefined && !HEADER_VALUE.test(profileArn)) {
    return { ok: false, reason: "was given a malformed profile ARN" };
  }
  if (authMethod !== undefined && !AUTH_METHODS.has(authMethod)) {
    return { ok: false, reason: "was given a credential with an unknown auth method" };
  }
  if (socialProvider !== undefined && !SOCIAL_PROVIDERS.has(socialProvider.toLowerCase())) {
    return { ok: false, reason: "was given a credential with an unknown social provider" };
  }
  return {
    ok: true,
    credential: withOptional<KiroMemoryCredential>(Object.assign(Object.create(null), { access }), {
      profileArn,
      authMethod,
      startUrl: fields.startUrl?.trim() ? fields.startUrl : undefined,
      socialProvider: socialProvider?.toLowerCase(),
    }),
  };
}

type Identity = { ok: true; idp: string } | { ok: false; reason: string };

/**
 * The identity provider a credential signs in with, or why it cannot be sent.
 * Only these combinations are accepted, so a credential whose fields disagree
 * is refused rather than sent under a guessed identity:
 *
 * - `external-idp` (or no auth method, with an external IdP token) →
 *   `ExternalOIDC`, with a profile ARN;
 * - `desktop` with a Google/GitHub `socialProvider` → `Google`/`Github`;
 * - `idc` (or no auth method) → `BuilderId` for the Builder ID profile or start
 *   URL, else `AWSIdC` with a profile ARN.
 *
 * The service resolves an AWSIdC or ExternalOIDC user only from the profile
 * ARN the request names (it has no default for them, unlike Builder ID and
 * social sign-ins), so those are refused locally without one. A social
 * provider on a non-desktop credential, or an external IdP token under another
 * auth method, is a contradiction. An API key names no identity provider.
 */
function identityOf(credential: KiroMemoryCredential): Identity {
  const { access, authMethod, profileArn, socialProvider, startUrl } = credential;
  if (authMethod === "apikey" || isApiKey(access)) {
    return {
      ok: false,
      reason: "needs a Kiro sign-in; an API key carries no identity provider, which the memory service requires",
    };
  }
  if (socialProvider !== undefined && authMethod !== "desktop") {
    return { ok: false, reason: "was given a credential naming a social provider for a non-social sign-in" };
  }
  const externalToken = isExternalIdpAccessToken(access);
  if (externalToken && authMethod !== undefined && authMethod !== "external-idp") {
    return { ok: false, reason: "was given an external IdP token under another auth method" };
  }
  const needsProfile = (idp: string): Identity =>
    profileArn
      ? { ok: true, idp }
      : { ok: false, reason: `needs the sign-in's Kiro profile ARN, which the service requires for ${idp}` };
  if (authMethod === "external-idp" || externalToken) return needsProfile("ExternalOIDC");
  if (authMethod === "desktop") {
    const idp = socialProvider === undefined ? undefined : SOCIAL_PROVIDERS.get(socialProvider);
    return idp
      ? { ok: true, idp }
      : {
          ok: false,
          reason:
            "cannot name the sign-in's identity provider; sign in to Kiro again so the Google/GitHub provider is recorded",
        };
  }
  // authMethod is "idc" or absent here.
  if (profileArn === BUILDER_ID_PROFILE_ARN || startUrl === BUILDER_ID_START_URL) return { ok: true, idp: "BuilderId" };
  return needsProfile("AWSIdC");
}

function identityHeaders(credential: KiroMemoryCredential, idp: string): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${credential.access}`, "X-Kiro-Idp": idp };
  if (idp === "ExternalOIDC") headers.TokenType = "EXTERNAL_IDP";
  if (credential.profileArn) headers["X-Kiro-Profile-Arn"] = credential.profileArn;
  return headers;
}

// --- local validation -------------------------------------------------------

const ID_PATTERN = /^[A-Za-z0-9-]+$/;

function invalid(operation: KiroMemoryOperation, detail: string): KiroMemoryError {
  return new KiroMemoryError(`Kiro memory ${operation} rejected locally: ${detail}`, operation, "invalid");
}

function checkId(operation: KiroMemoryOperation, field: string, value: unknown, max: number): void {
  if (typeof value !== "string" || value.length === 0) throw invalid(operation, `${field} is required`);
  if (value.length > max) throw invalid(operation, `${field} exceeds ${max} characters`);
  if (!ID_PATTERN.test(value)) throw invalid(operation, `${field} may contain only ASCII letters, digits and '-'`);
}

/** An optional string member: absent (undefined) is fine; anything else must be a string within bounds. */
function checkText(operation: KiroMemoryOperation, field: string, value: unknown, max: number): void {
  if (value === undefined) return;
  checkEntry(operation, field, value, max);
}

/**
 * A string that must be present: a supplied list entry, or a value the caller chose to send. Its bound is a
 * Smithy `@length`, which counts Unicode code points, so a string within the model is never refused for its
 * UTF-16 length (an emoji is one character to the service, two to JavaScript).
 */
function checkEntry(operation: KiroMemoryOperation, field: string, value: unknown, max: number): void {
  if (typeof value !== "string") throw invalid(operation, `${field} must be a string`);
  if (exceedsModeledLength(value, max)) throw invalid(operation, `${field} exceeds ${max} characters`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  // A proxy's isArray/getPrototypeOf traps are caller code: a throw there is "not a plain object", never an escape.
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Builds the `invalid` error for one public entry point (a method, or the client's construction). */
type Reject = (detail: string) => KiroMemoryError;

/**
 * Read one OWN member of a caller's object. An inherited member (from a class
 * prototype, or a polluted Object.prototype) is not something the caller
 * passed, and reads as absent: otherwise unrelated code could choose the
 * namespace a memory is written to. A throwing getter or proxy trap is refused
 * as invalid, never rethrown.
 */
function readMember(reject: Reject, field: string, value: object, key: string): unknown {
  try {
    return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  } catch {
    throw reject(`${field}.${key} could not be read`);
  }
}

/**
 * Copy the named members of a public method's request object or options bag
 * into a fresh plain object. JavaScript callers can pass anything, so a
 * non-object is refused locally instead of failing later as a TypeError or
 * being read as "no options", and every read is contained: a getter or proxy
 * trap that throws becomes `invalid`, never its own (possibly secret-bearing)
 * error. Validation and serialization then use only the copy, so nothing reads
 * the caller's object again. Undefined means none given. The copy has no
 * prototype and holds only the caller's own members, so a fixed key that the
 * caller left out stays absent even when Object.prototype carries it.
 */
function snapshotBag(
  reject: Reject,
  field: string,
  value: unknown,
  keys: readonly string[],
  shape: "plain" | "object" = "plain",
): Record<string, unknown> {
  const copy: Record<string, unknown> = Object.create(null);
  if (value === undefined) return copy;
  const accepted =
    shape === "plain" ? isPlainRecord(value) : value !== null && typeof value === "object" && !isArrayLike(value);
  if (!accepted) throw reject(`${field} must be an object`);
  for (const key of keys) {
    const member = readMember(reject, field, value as object, key);
    if (member !== undefined) copy[key] = member;
  }
  return copy;
}

function isArrayLike(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return true;
  }
}

/** Copy a caller's list, every read contained. Entries are checked by the caller. */
function snapshotList(reject: Reject, field: string, value: unknown, maxEntries: number): unknown[] {
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    isArray = false;
  }
  if (!isArray) throw reject(`${field} must be an array of strings`);
  const length = readMember(reject, field, value as object, "length");
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0) {
    throw reject(`${field} must be an array of strings`);
  }
  if (length > maxEntries) throw reject(`${field} holds more than ${maxEntries} entries`);
  const copy: unknown[] = [];
  for (let index = 0; index < length; index++) copy.push(readMember(reject, field, value as object, String(index)));
  return copy;
}

/**
 * Copy a caller's string map, every read contained. Values are checked by the
 * caller. The copy has no prototype, so every key, `__proto__` included, lands
 * as an own entry: assigning `__proto__` on an ordinary object would call
 * Object.prototype's setter instead, dropping the entry before it is checked
 * or sent.
 */
function snapshotRecord(reject: Reject, field: string, value: unknown, maxEntries: number): Record<string, unknown> {
  if (!isPlainRecord(value)) throw reject(`${field} must be an object of string values`);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    throw reject(`${field} could not be read`);
  }
  if (keys.length > maxEntries) throw reject(`${field} holds more than ${maxEntries} entries`);
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of keys) copy[key] = readMember(reject, field, value, key);
  return copy;
}

function checkSignal(reject: Reject, signal: unknown): AbortSignal | undefined {
  if (signal === undefined) return undefined;
  let isSignal = false;
  try {
    isSignal = signal instanceof AbortSignal;
  } catch {
    isSignal = false;
  }
  if (!isSignal) throw reject("signal must be an AbortSignal");
  return signal as AbortSignal;
}

/** Whether the caller's signal has fired. A signal subclass whose getter throws reads as not aborted. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && safeGet(signal, "aborted") === true;
}

/**
 * What to reject with once the caller's signal has fired: the signal's own
 * reason, the value the caller aborted with. Never the error that happened to
 * be caught: a network or body failure racing the abort is not the abort, and
 * may carry the token or memory content in its message.
 */
function abortReason(signal: AbortSignal): unknown {
  const reason = safeGet(signal, "reason");
  return reason !== undefined ? reason : new DOMException("This operation was aborted", "AbortError");
}

/**
 * Reject with the caller's reason once their signal has fired. Called before
 * any work and after every await: a credential source, fetch or body reader
 * that ignores the signal (or resolves just after it fires) must not let an
 * aborted call go on to send a request or report a result.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (isAborted(signal)) throw abortReason(signal as AbortSignal);
}

/** A call's outcome, held without throwing so the awaiting method can look at the signal first. */
type Settled = { ok: true; value: unknown } | { ok: false; error: unknown };

/**
 * Called by a public method directly on what it just awaited, in its own
 * continuation: an abort that landed while the method was resuming wins over
 * the result and over a rejection (which may be a server error the caller no
 * longer asked for). Otherwise the outcome is returned or rethrown as is.
 */
function resumed(outcome: Settled, signal: AbortSignal | undefined): unknown {
  throwIfAborted(signal);
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

const PUT_KEYS = [
  "content",
  "memoryId",
  "title",
  "summary",
  "memoryType",
  "scopes",
  "topic",
  "sessionId",
  "metadata",
  "namespace",
] as const;

/** The PutMemory request as sent: a plain copy of the caller's input, holding only checked values. */
interface PutRequest {
  namespace: string;
  content: string;
  memoryId?: string;
  title?: string;
  summary?: string;
  memoryType?: string;
  scopes?: string[];
  topic?: string;
  sessionId?: string;
  metadata?: Record<string, string>;
}

function validatePut(reject: Reject, input: Record<string, unknown>, namespace: unknown): PutRequest {
  const op = "PutMemory";
  const L = KIRO_MEMORY_LIMITS;
  checkId(op, "namespace", namespace, L.namespaceMaxLength);
  const { content } = input;
  if (typeof content !== "string" || content.length === 0) throw invalid(op, "content is required");
  if (exceedsModeledLength(content, L.contentMaxLength)) {
    throw invalid(op, `content exceeds ${L.contentMaxLength} characters`);
  }
  if (input.memoryId !== undefined) checkId(op, "memoryId", input.memoryId, L.idMaxLength);
  checkText(op, "title", input.title, L.textMaxLength);
  checkText(op, "summary", input.summary, L.textMaxLength);
  checkText(op, "topic", input.topic, L.labelMaxLength);
  checkText(op, "sessionId", input.sessionId, L.labelMaxLength);
  if (input.memoryType !== undefined && !(KIRO_MEMORY_TYPES as readonly unknown[]).includes(input.memoryType)) {
    throw invalid(op, `memoryType must be one of ${KIRO_MEMORY_TYPES.join(", ")}`);
  }
  let scopes: string[] | undefined;
  if (input.scopes !== undefined) {
    const entries = snapshotList(reject, "scopes", input.scopes, L.maxScopes);
    // A supplied entry must be a string: `undefined` inside the list is not "absent".
    for (const scope of entries) checkEntry(op, "scope", scope, L.scopeMaxLength);
    scopes = entries as string[];
  }
  let metadata: Record<string, string> | undefined;
  if (input.metadata !== undefined) {
    const entries = snapshotRecord(reject, "metadata", input.metadata, L.maxMetadataEntries);
    for (const [key, value] of Object.entries(entries)) {
      checkText(op, "metadata key", key, L.metadataKeyMaxLength);
      if (typeof value !== "string") throw invalid(op, "metadata values must be strings");
      checkText(op, "metadata value", value, L.metadataValueMaxLength);
    }
    metadata = entries as Record<string, string>;
  }
  return withOptional<PutRequest>(
    { namespace: namespace as string, content },
    {
      memoryId: input.memoryId,
      title: input.title,
      summary: input.summary,
      memoryType: input.memoryType,
      scopes,
      topic: input.topic,
      sessionId: input.sessionId,
      metadata,
    },
  );
}

// --- wire --------------------------------------------------------------------

/** Drop undefined members: the CBOR encoder refuses them, and an absent member is how Smithy omits a field. */
function compact(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined));
}

/** A modeled error: the namespace its shape lives in, the HTTP status the model binds it to, and its kind. */
interface ModeledError {
  namespace: string;
  status: number;
  kind: KiroMemoryErrorKind;
}

const SERVICE_NAMESPACE = MEMORY_SERVICE_NAMESPACE;

/** The errors every memory operation declares (the service's `CommonErrors`), plus the framework's validation error. */
const COMMON_ERRORS: Readonly<Record<string, ModeledError>> = {
  BadRequestException: { namespace: SERVICE_NAMESPACE, status: 400, kind: "invalid" },
  // Answered by the service framework before the operation runs (captured live for an invalid namespace).
  ValidationException: { namespace: MEMORY_VALIDATION_NAMESPACE, status: 400, kind: "invalid" },
  UnauthorizedException: { namespace: SERVICE_NAMESPACE, status: 401, kind: "unauthorized" },
  ForbiddenException: { namespace: SERVICE_NAMESPACE, status: 403, kind: "forbidden" },
  AccountSuspendedException: { namespace: SERVICE_NAMESPACE, status: 423, kind: "forbidden" },
  ThrottlingException: { namespace: SERVICE_NAMESPACE, status: 429, kind: "throttled" },
  InternalFailureException: { namespace: SERVICE_NAMESPACE, status: 500, kind: "unavailable" },
  ServiceUnavailableException: { namespace: SERVICE_NAMESPACE, status: 503, kind: "unavailable" },
};

/**
 * The errors each operation declares in the service model, with the status each
 * is bound to. Only an error in its operation's row, at its own status, gets its
 * kind. `ResourceNotFoundException` is declared by GetMemory and
 * ListMemoryChanges only: DeleteMemory is idempotent and answers success for a
 * memory that is gone, so a not-found answer to it is not "already deleted".
 */
const OPERATION_ERRORS: Readonly<Record<KiroMemoryOperation, Readonly<Record<string, ModeledError>>>> = {
  PutMemory: { ...COMMON_ERRORS, ConflictException: { namespace: SERVICE_NAMESPACE, status: 409, kind: "conflict" } },
  GetMemory: {
    ...COMMON_ERRORS,
    ResourceNotFoundException: { namespace: SERVICE_NAMESPACE, status: 404, kind: "notFound" },
  },
  DeleteMemory: { ...COMMON_ERRORS },
  ListMemoryChanges: {
    ...COMMON_ERRORS,
    ResourceNotFoundException: { namespace: SERVICE_NAMESPACE, status: 404, kind: "notFound" },
    MemoryVersionGoneException: { namespace: SERVICE_NAMESPACE, status: 410, kind: "gone" },
  },
};

/** Every error name the model declares on any memory operation: the only names an error ever repeats. */
const KNOWN_ERROR_TYPES: ReadonlySet<string> = new Set(
  Object.values(OPERATION_ERRORS).flatMap((errors) => Object.keys(errors)),
);

/**
 * Read the `__type` of a CBOR error body as a known error name. The shape id is
 * `namespace#Name` (RPCv2 lets the namespace be omitted). A name this client
 * does not know is not repeated anywhere: the field is service text, and only
 * the fixed names the model declares are safe to put in an error.
 */
function readErrorType(raw: unknown): { name: string; namespace?: string } | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) return undefined;
  const hash = raw.indexOf("#");
  const namespace = hash === -1 ? undefined : raw.slice(0, hash);
  const name = (hash === -1 ? raw : raw.slice(hash + 1)).split(":")[0];
  return KNOWN_ERROR_TYPES.has(name) ? { name, namespace } : undefined;
}

/**
 * Map an error response to a kind. A modeled error decides the kind only when
 * the operation declares it, from its own namespace, at the status the model
 * binds it to: anything else (a `ResourceNotFoundException` on a 500, or on
 * DeleteMemory) is an answer this client cannot trust and is `unavailable`.
 * Without a modeled error the status maps only to generic meanings that carry
 * no memory state (400/401/403/423/429); a bare 404/409/410 is a proxy or route
 * answer and is `unavailable`, never an empty listing or a completed delete.
 */
function errorKind(
  operation: KiroMemoryOperation,
  status: number,
  type: { name: string; namespace?: string } | undefined,
  bodyNamedAType: boolean,
): { kind: KiroMemoryErrorKind; modeled: boolean } {
  if (type) {
    const modeled = OPERATION_ERRORS[operation][type.name];
    if (!modeled || modeled.status !== status) return { kind: "unavailable", modeled: false };
    if (type.namespace !== undefined && type.namespace !== modeled.namespace) {
      return { kind: "unavailable", modeled: false };
    }
    return { kind: modeled.kind, modeled: true };
  }
  // A body that names an error this client does not know says the status is not a generic one.
  if (bodyNamedAType) return { kind: "unavailable", modeled: false };
  const kind: KiroMemoryErrorKind =
    status === 401
      ? "unauthorized"
      : status === 403 || status === 423
        ? "forbidden"
        : status === 429
          ? "throttled"
          : status === 400
            ? "invalid"
            : "unavailable";
  return { kind, modeled: false };
}

/** ArrayBuffer's own `byteLength` getter: it brand-checks its receiver, so only a real ArrayBuffer passes. */
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;

/**
 * Whether a body reader returned a real (non-shared) ArrayBuffer. `instanceof`
 * and `Symbol.toStringTag` can both be faked by a plain object, which
 * `new Uint8Array` would then read as an empty body; the intrinsic getter's
 * brand check cannot be, and it also accepts an ArrayBuffer from another realm.
 */
function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (!arrayBufferByteLength || !value || typeof value !== "object") return false;
  try {
    arrayBufferByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decode a CBOR response body. Smithy's decoder builds each map by assigning
 * `map[key] = value` on an ordinary object, so a `__proto__` key (which the
 * model allows in `metadata`) calls Object.prototype's setter: a string value
 * is silently dropped and an object value reparents the map. This decoder
 * builds maps with no prototype and defines every key as an own entry, refuses
 * a duplicate key, decodes text strictly as UTF-8, and refuses anything the
 * service model never sends (tags and simple values other than
 * true/false/null). Integers a number cannot hold exactly stay bigints, as
 * Smithy's do. An empty body is an empty structure.
 */
function decodeBody(bytes: Uint8Array): unknown {
  if (bytes.byteLength === 0) return Object.create(null);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // ignoreBOM: a leading U+FEFF is part of the text (memory content, a metadata key), not a byte-order mark
  // to strip. Smithy's decoder keeps it; stripping it would change content and merge distinct keys.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let at = 0;
  const need = (count: number): void => {
    if (at + count > bytes.byteLength) throw new Error("truncated CBOR");
  };
  const BREAK = Symbol("break");

  /** The argument of a head whose additional info is `minor`: a count, length or integer. */
  const argument = (minor: number): number | bigint => {
    if (minor < 24) return minor;
    if (minor === 24) {
      need(1);
      return view.getUint8(at++);
    }
    if (minor === 25) {
      need(2);
      const value = view.getUint16(at);
      at += 2;
      return value;
    }
    if (minor === 26) {
      need(4);
      const value = view.getUint32(at);
      at += 4;
      return value;
    }
    if (minor === 27) {
      need(8);
      const value = view.getBigUint64(at);
      at += 8;
      return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
    }
    throw new Error("malformed CBOR head");
  };
  const length = (minor: number): number => {
    const value = argument(minor);
    if (typeof value !== "number") throw new Error("CBOR length too large");
    return value;
  };
  const chunks = (major: number, minor: number): Uint8Array => {
    if (minor !== 31) {
      const size = length(minor);
      need(size);
      const chunk = bytes.subarray(at, at + size);
      at += size;
      return chunk;
    }
    // Indefinite length: definite chunks of the same major type, then a break.
    const parts: Uint8Array[] = [];
    for (;;) {
      need(1);
      const head = view.getUint8(at++);
      if (head === 0xff) break;
      if (head >> 5 !== major || (head & 0x1f) === 31) throw new Error("malformed CBOR chunk");
      parts.push(chunks(major, head & 0x1f));
    }
    const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    return joined;
  };
  const item = (depth: number): unknown => {
    if (depth > 64) throw new Error("CBOR nested too deeply");
    need(1);
    const head = view.getUint8(at++);
    const major = head >> 5;
    const minor = head & 0x1f;
    switch (major) {
      case 0:
        return argument(minor);
      case 1: {
        const value = argument(minor);
        return typeof value === "number" ? -1 - value : -BigInt(1) - value;
      }
      case 2:
        return Uint8Array.from(chunks(2, minor));
      case 3:
        return text.decode(chunks(3, minor));
      case 4: {
        const list: unknown[] = [];
        if (minor === 31) {
          for (let value = item(depth + 1); value !== BREAK; value = item(depth + 1)) list.push(value);
        } else {
          for (let count = length(minor); count > 0; count--) list.push(element(depth));
        }
        return list;
      }
      case 5: {
        const map: Record<string, unknown> = Object.create(null);
        const entry = (key: unknown): void => {
          if (typeof key !== "string") throw new Error("CBOR map key is not text");
          if (Object.hasOwn(map, key)) throw new Error("CBOR map repeats a key");
          Object.defineProperty(map, key, {
            value: element(depth),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        };
        if (minor === 31) {
          for (let key = item(depth + 1); key !== BREAK; key = item(depth + 1)) entry(key);
        } else {
          for (let count = length(minor); count > 0; count--) entry(element(depth));
        }
        return map;
      }
      case 6:
        throw new Error("CBOR tag the service model never sends");
      default:
        if (minor === 20) return false;
        if (minor === 21) return true;
        if (minor === 22) return null;
        if (minor === 25) {
          need(2);
          const half = view.getUint16(at);
          at += 2;
          const exponent = (half >> 10) & 0x1f;
          const fraction = half & 0x3ff;
          const sign = half & 0x8000 ? -1 : 1;
          if (exponent === 0) return sign * fraction * 2 ** -24;
          if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
          return sign * (1 + fraction / 1024) * 2 ** (exponent - 15);
        }
        if (minor === 26) {
          need(4);
          const value = view.getFloat32(at);
          at += 4;
          return value;
        }
        if (minor === 27) {
          need(8);
          const value = view.getFloat64(at);
          at += 8;
          return value;
        }
        if (minor === 31) return BREAK;
        throw new Error("CBOR simple value the service model never sends");
    }
  };
  /** An item where a break is not allowed. */
  const element = (depth: number): unknown => {
    const value = item(depth + 1);
    if (value === BREAK) throw new Error("unexpected CBOR break");
    return value;
  };
  const value = element(0);
  if (at !== bytes.byteLength) throw new Error("trailing bytes after CBOR item");
  return value;
}

/**
 * A decoded CBOR map, i.e. a Smithy structure. The decoder builds a map as a
 * plain object; a byte string decodes to a Uint8Array/Buffer, a list to an
 * array, and a tagged item to an object marked with a symbol. None of those is
 * a structure, so none may be read as one (an empty "structure" would be a
 * completed delete).
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) return undefined;
  } catch {
    return undefined;
  }
  return value;
}

/**
 * Thrown while reading a success response that does not match the service
 * model. The whole response is refused (kind `unavailable`): reading part of it
 * would hand the caller false state, and a change listing read in part would
 * let a caller keep a `to` cursor past memories it never saw.
 */
class MalformedResponse extends Error {}

function malformed(what: string): never {
  throw new MalformedResponse(what);
}

function requiredString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) malformed(`${field} missing`);
  return value;
}

/** A required memory id: non-empty, within the model's length and character set. */
function requiredId(record: Record<string, unknown>, field: string): string {
  const value = requiredString(record, field);
  if (value.length > KIRO_MEMORY_LIMITS.idMaxLength || !ID_PATTERN.test(value)) malformed(`${field} malformed`);
  return value;
}

/**
 * A required namespace: within the model's length and character set. Compared
 * with the request afterwards, but checked on its own too so a page or memory
 * never carries an out-of-model value into the caller even when no comparison
 * applies.
 */
function requiredNamespace(record: Record<string, unknown>, field: string): string {
  const value = requiredString(record, field);
  if (value.length > KIRO_MEMORY_LIMITS.namespaceMaxLength || !ID_PATTERN.test(value)) malformed(`${field} malformed`);
  return value;
}

/**
 * Whether a string is longer than a Smithy `@length` bound. Smithy counts
 * Unicode code points, not UTF-16 units, so a valid memory holding emoji may
 * have a JavaScript `length` above the bound; only a string with more code
 * points than the bound is out of model. Requests and responses use this same
 * count, so the client neither refuses a request the service accepts nor
 * accepts an answer the service could not have given.
 */
function exceedsModeledLength(value: string, max: number): boolean {
  if (value.length <= max) return false;
  let count = 0;
  for (const _ of value) if (++count > max) return true;
  return false;
}

/** Memory content: required where the model requires it, and always 1 to 65,536 characters. */
function checkContent(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) malformed(`${field} missing`);
  if (exceedsModeledLength(value, KIRO_MEMORY_LIMITS.contentMaxLength))
    malformed(`${field} exceeds its modeled length`);
  return value;
}

/** CBOR may decode an epoch-millis Long as a bigint; normalize to number, refusing one a number cannot hold exactly. */
function requiredMillis(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint" && Number.isSafeInteger(Number(value))) return Number(value);
  return malformed(`${field} missing`);
}

/**
 * An optional member. In the Smithy model an optional member is omitted, never
 * sent as null, so only an absent member (undefined) is "not set". An explicit
 * null, like any other wrong shape, fails the whole response: reading it as
 * absent would hide a protocol change behind silently dropped data. Every
 * string, list and map is held to the length and count the service model
 * declares for it: an answer outside the model is not the service's, and
 * passing it on would hand callers (and the memory tools' model context) data
 * the service could never have stored.
 */
function optionalString(record: Record<string, unknown>, field: string, max: number): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") malformed(`${field} malformed`);
  if (exceedsModeledLength(value, max)) malformed(`${field} exceeds its modeled length`);
  return value;
}

function optionalStringArray(
  record: Record<string, unknown>,
  field: string,
  maxEntries: number,
  maxLength: number,
): string[] | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) malformed(`${field} malformed`);
  if (value.length > maxEntries) malformed(`${field} holds more entries than modeled`);
  if ((value as string[]).some((entry) => exceedsModeledLength(entry, maxLength))) {
    malformed(`${field} entry exceeds its modeled length`);
  }
  return [...(value as string[])];
}

function optionalStringMap(
  record: Record<string, unknown>,
  field: string,
  maxEntries: number,
  keyMaxLength: number,
  valueMaxLength: number,
): Record<string, string> | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  const map = asRecord(value);
  if (!map) malformed(`${field} malformed`);
  const entries = Object.entries(map);
  if (!entries.every(([, entry]) => typeof entry === "string")) malformed(`${field} malformed`);
  if (entries.length > maxEntries) malformed(`${field} holds more entries than modeled`);
  for (const [key, entry] of entries as [string, string][]) {
    if (exceedsModeledLength(key, keyMaxLength)) malformed(`${field} key exceeds its modeled length`);
    if (exceedsModeledLength(entry, valueMaxLength)) malformed(`${field} value exceeds its modeled length`);
  }
  return { ...(map as Record<string, string>) };
}

/** An optional structure member (a change's memory): absent is undefined; null or a non-record is malformed. */
function optionalRecord(record: Record<string, unknown>, field: string): Record<string, unknown> | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  return asRecord(value) ?? malformed(`${field} malformed`);
}

function withOptional<T extends object>(target: T, fields: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) (target as Record<string, unknown>)[key] = value;
  }
  return target;
}

/**
 * An optional member of an object this module built, read as its own member
 * only. The results handed to callers are ordinary objects, so an absent member
 * would otherwise read through to Object.prototype; whatever was polluted there
 * is not something the service answered.
 */
function ownMember<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function unreadable(operation: KiroMemoryOperation, what: string): KiroMemoryError {
  return new KiroMemoryError(`Kiro memory ${operation} returned ${what}`, operation, "unavailable");
}

/** Run a response reader, turning any shape mismatch into one `unavailable` error naming the field. */
function readResponse<T>(operation: KiroMemoryOperation, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof MalformedResponse) {
      throw unreadable(operation, `a response this client cannot read (${error.message})`);
    }
    throw error;
  }
}

const MEMORY_STATUSES: ReadonlySet<string> = new Set<KiroMemoryStatus>(["active", "retired"]);
const CHANGE_TYPES: ReadonlySet<string> = new Set<KiroMemoryChange["type"]>(["ADD", "UPDATE", "REMOVE"]);

/** The optional members Memory and MemoryChangeEntry share, each held to its modeled bound. */
function memoryLabels(record: Record<string, unknown>) {
  const L = KIRO_MEMORY_LIMITS;
  return {
    title: optionalString(record, "title", L.textMaxLength),
    summary: optionalString(record, "summary", L.textMaxLength),
    // The service may add a memory type newer than this client knows, so it stays an open string. The model
    // gives an enum value no length; a label's bound keeps an unbounded one out.
    memoryType: optionalString(record, "memoryType", L.labelMaxLength),
    scopes: optionalStringArray(record, "scopes", L.maxScopes, L.scopeMaxLength),
    topic: optionalString(record, "topic", L.labelMaxLength),
    metadata: optionalStringMap(
      record,
      "metadata",
      L.maxMetadataEntries,
      L.metadataKeyMaxLength,
      L.metadataValueMaxLength,
    ),
  };
}

function parseMemory(raw: unknown): KiroMemory {
  const record = asRecord(raw) ?? malformed("memory missing");
  const status = requiredString(record, "status");
  // A status this client does not know is not "active": refusing it beats reporting a memory as live.
  if (!MEMORY_STATUSES.has(status)) malformed("status unknown");
  const content = checkContent(record.content, "content");
  return withOptional<KiroMemory>(
    {
      memoryId: requiredId(record, "memoryId"),
      namespace: requiredNamespace(record, "namespace"),
      content,
      status: status as KiroMemoryStatus,
      createdAt: requiredMillis(record, "createdAt"),
      updatedAt: requiredMillis(record, "updatedAt"),
    },
    { ...memoryLabels(record), sessionId: optionalString(record, "sessionId", KIRO_MEMORY_LIMITS.labelMaxLength) },
  );
}

function parseChange(raw: unknown): KiroMemoryChange {
  const record = asRecord(raw) ?? malformed("change malformed");
  const type = requiredString(record, "type");
  if (!CHANGE_TYPES.has(type)) malformed("change type unknown");
  const change: KiroMemoryChange = {
    type: type as KiroMemoryChange["type"],
    memoryId: requiredId(record, "memoryId"),
    changedAt: requiredMillis(record, "changedAt"),
  };
  if (change.type === "REMOVE") {
    // The model omits the memory on a REMOVE; one that carries it (or a null) is not a change this client knows.
    if (record.memory !== undefined) malformed("memory present on REMOVE");
    return change;
  }
  // ADD/UPDATE carry the memory. Without it the change cannot be applied, and skipping it
  // while keeping the page's cursor would lose that memory for good.
  const entry = optionalRecord(record, "memory") ?? malformed("memory missing on ADD/UPDATE");
  const memoryId = requiredId(entry, "memoryId");
  if (memoryId !== change.memoryId) malformed("memory.memoryId does not match the change");
  change.memory = withOptional<KiroMemoryChangeEntry>(
    { memoryId, updatedAt: requiredMillis(entry, "updatedAt") },
    {
      content: entry.content === undefined ? undefined : checkContent(entry.content, "memory.content"),
      ...memoryLabels(entry),
    },
  );
  return change;
}

/**
 * Check that a change page answers the request that was sent. A page is only
 * meaningful relative to its selectors: the model echoes `from` (absent for a
 * full sync) and resolves `to`; a full sync carries every memory as an ADD and
 * no other change. A page that answers a different question would let a caller
 * fold a delta as the complete set, or keep a cursor past memories it never saw.
 */
function checkPageAnswersRequest(
  page: KiroMemoryChangePage,
  request: { namespace: string; from?: string; to?: string },
): void {
  // The page is built here, but its optional members are absent when not sent: read them as own members,
  // so a polluted Object.prototype cannot make a full sync look like a delta (or the reverse).
  if (page.namespace !== request.namespace) malformed("namespace differs from the request");
  if (ownMember(page, "from") !== request.from) {
    malformed(request.from === undefined ? "from present on a full sync" : "from differs from the request");
  }
  if (request.to !== undefined && request.to !== "latest" && page.to !== request.to) {
    malformed("to differs from the request");
  }
  if (request.from === undefined && page.changes.some((change) => change.type !== "ADD")) {
    malformed("a full sync holds a change other than ADD");
  }
}

function parseChangePage(raw: unknown): KiroMemoryChangePage {
  const record = asRecord(raw) ?? malformed("change page missing");
  if (!Array.isArray(record.changes)) malformed("changes missing");
  return withOptional<KiroMemoryChangePage>(
    {
      namespace: requiredNamespace(record, "namespace"),
      to: requiredVersionToken(record, "to"),
      // One unreadable change fails the page: a caller that kept `to` would never see it again.
      changes: record.changes.map(parseChange),
    },
    {
      // The model's full-sync marker is an omitted `from`. The downstream answers "" there and the
      // service maps it to absent; an empty `from` still means no version, never a token.
      from: optionalVersionToken(record, "from"),
      // An empty token is not "no more pages": stopping there and keeping `to` would skip the rest.
      nextToken: optionalPaginationToken(record),
    },
  );
}

function requiredVersionToken(record: Record<string, unknown>, field: string): string {
  const value = requiredString(record, field);
  if (value.length > KIRO_MEMORY_LIMITS.versionTokenMaxLength) malformed(`${field} malformed`);
  return value;
}

function optionalVersionToken(record: Record<string, unknown>, field: string): string | undefined {
  const value = optionalString(record, field, KIRO_MEMORY_LIMITS.versionTokenMaxLength);
  if (value === undefined || value === "") return undefined;
  return value;
}

function optionalPaginationToken(record: Record<string, unknown>): string | undefined {
  const value = optionalString(record, "nextToken", KIRO_MEMORY_LIMITS.paginationTokenMaxLength);
  if (value === undefined) return undefined;
  if (value.length === 0) malformed("nextToken malformed");
  return value;
}

/** Read one response header from a caller-supplied (possibly hostile) Response. Any throw reads as absent. */
function responseHeader(response: unknown, name: string): string | undefined {
  try {
    const headers = safeGet(response, "headers");
    const get = safeGet(headers, "get");
    if (typeof get !== "function") return undefined;
    const value: unknown = get.call(headers, name);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Build a memory client. Nothing is sent until a method is called. */
export function createKiroMemoryClient(options: KiroMemoryClientOptions): KiroMemoryClient {
  // The options are caller data: copy them once through contained reads, then use only the copy.
  const reject: Reject = (detail) =>
    new KiroMemoryError(`Kiro memory client options rejected: ${detail}`, "PutMemory", "invalid");
  const settings = snapshotBag(
    reject,
    "options",
    options ?? null,
    ["getCredential", "endpoint", "namespace", "fetch"],
    "object",
  );
  const getCredential = settings.getCredential;
  if (typeof getCredential !== "function") throw reject("getCredential must be a function");
  if (settings.fetch !== undefined && typeof settings.fetch !== "function") throw reject("fetch must be a function");
  if (settings.endpoint !== undefined && typeof settings.endpoint !== "string") {
    throw reject("endpoint must be a string URL");
  }
  if (settings.namespace !== undefined) {
    checkId("PutMemory", "namespace", settings.namespace, KIRO_MEMORY_LIMITS.namespaceMaxLength);
  }
  const endpoint = resolveKiroMemoryEndpoint(settings.endpoint as string | undefined);
  const defaultNamespace = (settings.namespace as string | undefined) ?? KIRO_MEMORY_DEFAULT_NAMESPACE;
  const fetchImpl = (settings.fetch as typeof fetch | undefined) ?? fetch;
  /** A per-call namespace: only `undefined` means "use the client's"; null or another value is checked as given. */
  const namespaceOf = (value: unknown): unknown => (value === undefined ? defaultNamespace : value);
  const rejectFor =
    (operation: KiroMemoryOperation): Reject =>
    (detail) =>
      invalid(operation, detail);

  /**
   * Resolve the credential and copy the fields this client uses into a plain
   * object. The source is caller code: a rejection, a throwing getter or a
   * wrong-typed field must surface as `unauthorized`, never as the source's own
   * error (which may hold the token), and never as a credential with that field
   * quietly dropped.
   */
  async function resolveCredential(
    operation: KiroMemoryOperation,
    signal: AbortSignal | undefined,
  ): Promise<CredentialSnapshot> {
    let raw: unknown;
    try {
      raw = await (getCredential as KiroMemoryClientOptions["getCredential"])();
    } catch (error) {
      // A credential failure racing the caller's abort is not the answer: the abort is.
      throwIfAborted(signal);
      throw new KiroMemoryError(
        `Kiro memory ${operation} has no usable Kiro credential${failureSummary(error)}`,
        operation,
        "unauthorized",
      );
    }
    throwIfAborted(signal);
    return snapshotCredential(raw);
  }

  async function call(
    operation: KiroMemoryOperation,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    // An already-aborted call does no work at all: not even the credential is resolved.
    throwIfAborted(signal);
    const snapshot = await resolveCredential(operation, signal);
    // resolveCredential checked after its own await, but awaiting it is another boundary: an abort landing
    // between its return and this resumption must still stop the request before it is sent.
    throwIfAborted(signal);
    if (!snapshot.ok) {
      throw new KiroMemoryError(`Kiro memory ${operation} ${snapshot.reason}`, operation, "unauthorized");
    }
    const credential = snapshot.credential;
    const identity = identityOf(credential);
    if (!identity.ok) {
      throw new KiroMemoryError(`Kiro memory ${operation} ${identity.reason}`, operation, "unauthorized");
    }
    const idp = identity.idp;

    let response: Response;
    let status: number;
    let readBody: () => Promise<ArrayBuffer>;
    let speaksProtocol = false;
    try {
      response = await fetchImpl(`${endpoint}${SERVICE_PATH}${operation}`, {
        method: "POST",
        headers: {
          "smithy-protocol": "rpc-v2-cbor",
          "Content-Type": "application/cbor",
          Accept: "application/cbor",
          ...identityHeaders(credential, idp),
        },
        body: cbor.serialize(compact(body)) as Uint8Array<ArrayBuffer>,
        signal,
      });
      // An injected fetch is caller code; refuse an answer that is not Response-shaped here rather than
      // letting a later property read throw a raw TypeError. (Duck-typed: a host may install its own Response.)
      // Every read of it is contained, and the status is captured once.
      const bodyReader = safeGet(response, "arrayBuffer");
      const answered = safeGet(response, "status");
      if (typeof bodyReader !== "function" || typeof answered !== "number") {
        throw new TypeError("fetch did not return a Response");
      }
      status = answered;
      readBody = () => (bodyReader as () => Promise<ArrayBuffer>).call(response);
      // The service marks every answer, success or error, with the protocol it speaks (Smithy's own RPCv2
      // client refuses one without it). A proxy, load balancer or login page does not.
      speaksProtocol = responseHeader(response, "smithy-protocol")?.toLowerCase() === "rpc-v2-cbor";
    } catch (error) {
      // The caller's abort is theirs to see, as the signal's own reason. The caught error is not that reason
      // just because the signal has fired: a network failure racing the abort may hold the token, so it is
      // never passed through. Anything else is summarised.
      if (isAborted(signal)) throw abortReason(signal as AbortSignal);
      throw new KiroMemoryError(
        `Kiro memory ${operation} request failed${failureSummary(error)}`,
        operation,
        "unavailable",
      );
    }
    // A fetch that ignored the signal and answered anyway: the caller has already given up on this call.
    throwIfAborted(signal);

    let decoded: unknown;
    let decodeFailed = false;
    try {
      // The body reader is caller code too: only an ArrayBuffer is a body. `null`, a string or a typed array
      // is not an empty body, and reading one as such would turn a broken answer into an empty success.
      const bytes: unknown = await readBody();
      if (!isArrayBuffer(bytes)) throw new TypeError("body is not an ArrayBuffer");
      decoded = decodeBody(new Uint8Array(bytes));
    } catch {
      // A body read can fail on the caller's abort too; that abort is theirs (as the signal's reason), not
      // a server fault, and never the raced error itself.
      if (isAborted(signal)) throw abortReason(signal as AbortSignal);
      decodeFailed = true;
    }
    // Likewise a body reader that resolved after the abort: no result, error or success, is reported.
    throwIfAborted(signal);

    if (status !== 200) {
      // Only the service's own CBOR error body names a modeled error, and only one its operation declares at
      // its own status decides the kind (see errorKind). A header never names it, and an answer that is not
      // marked as the service's protocol names nothing.
      const errorBody = decodeFailed || !speaksProtocol ? undefined : asRecord(decoded);
      const rawType = errorBody ? safeGet(errorBody, "__type") : undefined;
      const type = readErrorType(rawType);
      const { kind, modeled } = errorKind(operation, status, type, rawType !== undefined);
      const rawMessage = errorBody ? (safeGet(errorBody, "message") ?? safeGet(errorBody, "Message")) : undefined;
      // Any other service text may echo the request (memory content included), so only known fixed texts pass.
      const serviceMessage =
        modeled && typeof rawMessage === "string" && KNOWN_SERVICE_MESSAGES.has(rawMessage) ? rawMessage : undefined;
      // A known name is a fixed spelling and safe to show; it is reported as `errorType` only when it is the
      // operation's own error at its own status, so a caller can rely on it.
      const detail = [type?.name, serviceMessage].filter(Boolean).join(": ");
      throw new KiroMemoryError(
        `Kiro memory ${operation} failed: ${status}${detail ? ` ${detail}` : ""}${type && !modeled ? " (not this operation's error at this status)" : ""}`,
        operation,
        kind,
        status,
        modeled ? type?.name : undefined,
      );
    }
    // RPCv2 answers success with 200 only, marked with its protocol. Any other success-looking answer (a 204
    // or an unmarked 200 from a proxy) is not the service's: reading it as an empty DeleteMemory success would
    // report a delete that never ran.
    if (!speaksProtocol) throw unreadable(operation, "a response not marked as the service's protocol");
    if (decodeFailed) throw unreadable(operation, "a response that is not CBOR");
    return decoded;
  }

  /**
   * What every public method awaits: call()'s outcome, settled and never rejected, so the method itself
   * decides what to report once it resumes (see resumed()). No helper can check on its caller's behalf:
   * resuming the caller is one more await boundary, and an abort landing there must still win.
   */
  async function send(
    operation: KiroMemoryOperation,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<Settled> {
    try {
      return { ok: true, value: await call(operation, body, signal) };
    } catch (error) {
      return { ok: false, error };
    }
  }

  const client: KiroMemoryClient = {
    endpoint,
    namespace: defaultNamespace,

    async put(input, signal) {
      const op = "PutMemory";
      const reject = rejectFor(op);
      // `null` is refused like any non-object: only `undefined` is "not given", and put needs an input.
      const fields = snapshotBag(reject, "input", input ?? null, PUT_KEYS);
      const abort = checkSignal(reject, signal);
      const request = validatePut(reject, fields, namespaceOf(fields.namespace));
      // resumed() runs in this method's own continuation, so every line after it runs with no abort seen.
      const raw = resumed(
        await send(
          op,
          {
            namespace: request.namespace,
            content: request.content,
            clientToken: request.memoryId,
            title: request.title,
            summary: request.summary,
            memoryType: request.memoryType,
            scopes: request.scopes,
            topic: request.topic,
            sessionId: request.sessionId,
            metadata: request.metadata,
          },
          abort,
        ),
        abort,
      );
      const memoryId = readResponse(op, () => {
        const id = requiredId(asRecord(raw) ?? malformed("response missing"), "memoryId");
        // A supplied id is the memory's stable id (clientToken); an answer naming another memory is not this write.
        if (request.memoryId !== undefined && id !== request.memoryId) malformed("memoryId differs from the request");
        return id;
      });
      return { memoryId };
    },

    async get(memoryId, opts) {
      const op = "GetMemory";
      const reject = rejectFor(op);
      const options = snapshotBag(reject, "options", opts, ["namespace", "signal"]);
      const abort = checkSignal(reject, options.signal);
      const namespace = namespaceOf(options.namespace);
      checkId(op, "namespace", namespace, KIRO_MEMORY_LIMITS.namespaceMaxLength);
      checkId(op, "memoryId", memoryId, KIRO_MEMORY_LIMITS.idMaxLength);
      const raw = resumed(await send(op, { namespace, memoryId }, abort), abort);
      const memory = readResponse(op, () => parseMemory(asRecord(raw)?.memory));
      // The service scopes by namespace; an answer from another partition, or for another id, is not this memory.
      if (memory.namespace !== namespace || memory.memoryId !== memoryId) {
        throw unreadable(op, "a memory other than the one requested");
      }
      return memory;
    },

    async delete(memoryId, opts) {
      const op = "DeleteMemory";
      const reject = rejectFor(op);
      const options = snapshotBag(reject, "options", opts, ["namespace", "retiredReason", "signal"]);
      const abort = checkSignal(reject, options.signal);
      const namespace = namespaceOf(options.namespace);
      checkId(op, "namespace", namespace, KIRO_MEMORY_LIMITS.namespaceMaxLength);
      checkId(op, "memoryId", memoryId, KIRO_MEMORY_LIMITS.idMaxLength);
      const { retiredReason } = options;
      const max = KIRO_MEMORY_LIMITS.retiredReasonMaxLength;
      if (
        retiredReason !== undefined &&
        (typeof retiredReason !== "string" || retiredReason.length === 0 || exceedsModeledLength(retiredReason, max))
      ) {
        throw invalid(op, `retiredReason must be a string of 1-${max} characters`);
      }
      // The model documents delete as idempotent: the service answers success for a memory that is already
      // deleted or never existed, and declares no not-found error for it. So no error is success here; a
      // ResourceNotFoundException (from a proxy, a wrong route, or a service fault) is reported as unavailable.
      const raw = resumed(await send(op, { namespace, memoryId, retiredReason }, abort), abort);
      readResponse(op, () => {
        // DeleteMemoryResponse is an empty structure.
        if (!asRecord(raw)) malformed("response missing");
      });
    },

    async listChanges(input, signal) {
      const op = "ListMemoryChanges";
      const reject = rejectFor(op);
      const request = snapshotBag(reject, "input", input, ["namespace", "from", "to", "nextToken", "maxResults"]);
      const abort = checkSignal(reject, signal);
      const namespace = namespaceOf(request.namespace);
      const { from, to, nextToken, maxResults } = request;
      checkId(op, "namespace", namespace, KIRO_MEMORY_LIMITS.namespaceMaxLength);
      checkText(op, "from", from, KIRO_MEMORY_LIMITS.versionTokenMaxLength);
      checkText(op, "to", to, KIRO_MEMORY_LIMITS.versionTokenMaxLength);
      checkText(op, "nextToken", nextToken, KIRO_MEMORY_LIMITS.paginationTokenMaxLength);
      if (from === "" || to === "" || nextToken === "") {
        throw invalid(op, "from, to and nextToken must not be empty");
      }
      const { minResultsPerChangePage: min, maxResultsPerChangePage: max } = KIRO_MEMORY_LIMITS;
      if (
        maxResults !== undefined &&
        (typeof maxResults !== "number" || !Number.isInteger(maxResults) || maxResults < min || maxResults > max)
      ) {
        throw invalid(op, `maxResults must be an integer from ${min} to ${max}`);
      }
      const raw = resumed(await send(op, { namespace, from, to, nextToken, maxResults }, abort), abort);
      return readResponse(op, () => {
        const page = parseChangePage(raw);
        checkPageAnswersRequest(page, {
          namespace: namespace as string,
          from: from as string | undefined,
          to: to as string | undefined,
        });
        return page;
      });
    },

    async listAll(opts) {
      const reject = rejectFor("ListMemoryChanges");
      const options = snapshotBag(reject, "options", opts, ["namespace", "signal"]);
      const signal = checkSignal(reject, options.signal);
      const byId = new Map<string, KiroMemoryChangeEntry>();
      const seenTokens = new Set<string>();
      let nextToken: string | undefined;
      let version: string | undefined;
      try {
        do {
          // A full sync: `from` omitted, so listChanges refuses any page that is not one (see
          // checkPageAnswersRequest), and a delta can never be folded as the complete set.
          const page = await client.listChanges(withOptional({}, { namespace: options.namespace, nextToken }), signal);
          throwIfAborted(signal);
          // Every page of one traversal is pinned to the `to` resolved on the first; a different one
          // means the pages do not describe one version and the fold below would be wrong.
          if (version !== undefined && page.to !== version) {
            throw unreadable("ListMemoryChanges", "pages of one listing that disagree on its version");
          }
          version = page.to;
          for (const change of page.changes)
            byId.set(change.memoryId, ownMember(change, "memory") as KiroMemoryChangeEntry);
          nextToken = ownMember(page, "nextToken");
          // A token seen before would page this listing forever.
          if (nextToken !== undefined) {
            if (seenTokens.has(nextToken)) {
              throw unreadable("ListMemoryChanges", "a pagination token it already returned");
            }
            seenTokens.add(nextToken);
          }
        } while (nextToken);
      } catch (error) {
        // The caller's abort wins over anything listChanges threw, even a value that looks like notFound.
        throwIfAborted(signal);
        // A full listing answers the modeled ResourceNotFoundException on its first page until the user's
        // first write creates the view. Only that error is notFound (see errorKind); a proxy 404 is not.
        if (error instanceof KiroMemoryError && error.kind === "notFound" && version === undefined) {
          return { memories: [] };
        }
        throw error;
      }
      throwIfAborted(signal);
      return withOptional({ memories: [...byId.values()] }, { version });
    },
  };
  return client;
}
