// Feature 1: Extension Registration
//
// Entry point that wires all features together via pi.registerProvider().

import type { Api, Model, OAuthCredentials, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatSafeError } from "./debug.js";
import { getKiroEndpoints, resolveApiRegion } from "./endpoints.js";
import { loadKiroFooterConfig } from "./footer.js";
import { registerKiroUsageFooter } from "./footer-lifecycle.js";
import { getKiroCliCredentials, getKiroCliSocialToken } from "./kiro-cli.js";
import { getKiroIdeCredentials } from "./kiro-ide.js";
import { setExtensionContext } from "./login-ui.js";
import { resolveKiroProfileArn } from "./management.js";
import type { KiroMemoryCredential } from "./memory.js";
import { loadKiroMemoryToolsConfig, registerKiroMemoryTools } from "./memory-tools.js";
import { getCachedModels, isCacheStale, type KiroModel, updateKiroModelsCache } from "./models.js";
import type { KiroCredentials } from "./oauth.js";
import { loginKiro, refreshKiroToken } from "./oauth.js";
import { getPiHostKiroCredentials } from "./pi-auth-store.js";
import { createKiroStream } from "./stream.js";
import { fetchKiroUsage } from "./usage.js";
import { loadKiroUsageTracking } from "./usage-tracking.js";

export { resolveApiRegion } from "./endpoints.js";
export type { KiroProviderAttempts } from "./errors.js";
export { KiroApiError } from "./errors.js";
export type { KiroStreamEvent } from "./event-parser.js";
export {
  isKiroToolStructureRule,
  KIRO_TOOL_STRUCTURE_RULES,
  KIRO_VALIDATION_MESSAGES,
  type KiroRepairResult,
  type KiroToolStructureRule,
  type KiroValidationError,
  type KiroValidationResult,
  KiroValidationRule,
  kiroConversationEntries,
  repairKiroConversation,
  SYNTHETIC_FAILED_TOOL_RESULT_TEXT,
  validateKiroConversation,
  validateKiroToolStructure,
} from "./history-validator.js";
export { KiroManagementHttpError } from "./management.js";
export {
  createKiroMemoryClient,
  KIRO_MEMORY_DEFAULT_ENDPOINT,
  KIRO_MEMORY_DEFAULT_NAMESPACE,
  KIRO_MEMORY_ENDPOINT_ENV,
  KIRO_MEMORY_LIMITS,
  KIRO_MEMORY_TYPES,
  type KiroListMemoryChangesInput,
  type KiroMemory,
  type KiroMemoryChange,
  type KiroMemoryChangeEntry,
  type KiroMemoryChangePage,
  type KiroMemoryClient,
  type KiroMemoryClientOptions,
  type KiroMemoryCredential,
  KiroMemoryError,
  type KiroMemoryErrorKind,
  type KiroMemoryOperation,
  type KiroMemoryStatus,
  type KiroMemoryType,
  type KiroPutMemoryInput,
  kiroMemoryIdpHeader,
  resolveKiroMemoryEndpoint,
} from "./memory.js";
export { KIRO_MODEL_IDS, kiroModels, resolveKiroModel } from "./models.js";
// Kiro's own error vocabulary and the predicates this provider classifies it
// with. Published so consumers can interpret a reason code without an error
// instance in hand (e.g. a persisted log line) instead of hardcoding copies of
// the literals, which drift when the service adds a code.
export type { KiroReasonCode } from "./retry.js";
export {
  CAPACITY_PATTERN,
  isCapacityError,
  isNonRetryableBodyError,
  isTooBigError,
  KIRO_REASON_CODES,
  NON_RETRYABLE_BODY_PATTERNS,
  TOO_BIG_PATTERNS,
} from "./retry.js";
export type { KiroCredentialAccessor, KiroCredentialLike, KiroStreamOptions } from "./stream.js";
export { streamKiro } from "./stream.js";
export {
  EMPTY_CONTENT_PLACEHOLDER,
  type KiroHistoryEntry,
  type KiroToolResult,
  type KiroToolUse,
  type KiroUserInputMessage,
} from "./transform.js";

type KiroRefreshModelsContext = Omit<RefreshModelsContext, "credential" | "store"> & {
  credential?: RefreshModelsContext["credential"] | KiroCredentials;
  store?: RefreshModelsContext["store"];
};

type KiroRefreshCredential = KiroRefreshModelsContext["credential"];

/**
 * Local credential discovery. Every source is a file or environment read, so this
 * stays callable from the synchronous registration path.
 */
function resolveLocalCredential(): KiroRefreshCredential {
  const apiKey = process.env.KIRO_API_KEY;
  if (apiKey) return { type: "api_key", key: apiKey };
  try {
    return getKiroCliSocialToken() ?? getKiroCliCredentials() ?? getKiroIdeCredentials() ?? undefined;
  } catch (error) {
    console.warn(`[pi-provider-kiro] Failed to read local Kiro credentials: ${formatSafeError(error)}`);
    return undefined;
  }
}

/**
 * Resolve local credentials in OAuth form for footer usage lookups. Usage limits
 * require an access token + region + profile ARN, so a bare API-key credential
 * (which has no profile ARN to query) yields undefined and the footer stays hidden.
 *
 * Prefers pi's own persisted credential (~/.pi/agent/auth.json) since that is the
 * one pi hands the provider at runtime; a kiro-cli/IDE credential may not exist.
 */
function resolveOAuthCredential(): OAuthCredentials | undefined {
  const hostCredential = getPiHostKiroCredentials();
  if (hostCredential) return hostCredential as OAuthCredentials;
  const credential = resolveLocalCredential();
  return credential && "access" in credential ? (credential as OAuthCredentials) : undefined;
}

/**
 * The credential memory tools send, resolved per call. Same precedence as the
 * footer: pi's own persisted credential, then kiro-cli / IDE. `KIRO_API_KEY` is
 * not used: the memory service requires an identity provider, which an API key
 * does not carry.
 */
async function resolveMemoryCredential(): Promise<KiroMemoryCredential | undefined> {
  const oauth = resolveOAuthCredential() as KiroCredentials | undefined;
  // Only the stored credential's own fields describe the sign-in; an inherited one (a polluted
  // Object.prototype) must not supply its identity provider or profile.
  const own = <K extends keyof KiroCredentials>(key: K): KiroCredentials[K] | undefined =>
    oauth && Object.hasOwn(oauth, key) ? oauth[key] : undefined;
  const access = own("access");
  if (!access) return undefined;
  const authMethod = own("authMethod");
  // The service resolves an IAM Identity Center or external IdP user only from the profile ARN the request
  // names, and the memory client refuses those sign-ins without one. A device-code IdC login or the Kiro
  // IDE's token stores none, so look it up the way model requests do (KIRO_PROFILE_ARN, else the
  // management API's profile list, cached per token).
  let profileArn = own("profileArn");
  if (!profileArn && (authMethod === "idc" || authMethod === "external-idp")) {
    try {
      profileArn = await resolveKiroProfileArn({ accessToken: access, region: resolveApiRegion(own("region")) });
    } catch (error) {
      // No profile: the memory client refuses the sign-in locally, naming the missing profile ARN.
      console.warn(`[pi-provider-kiro] Kiro memory could not resolve a profile: ${formatSafeError(error)}`);
    }
  }
  return {
    access,
    profileArn,
    authMethod,
    startUrl: own("startUrl"),
    socialProvider: own("socialProvider"),
  };
}

function credentialRegion(credential: KiroRefreshCredential): string {
  const oauthCredential = credential && "access" in credential ? (credential as KiroCredentials) : undefined;
  return resolveApiRegion(oauthCredential?.region);
}

async function refreshCatalog(
  credential: KiroRefreshCredential,
  context: Pick<KiroRefreshModelsContext, "allowNetwork" | "force" | "signal">,
): Promise<KiroModel[]> {
  const oauthCredential = credential && "access" in credential ? (credential as KiroCredentials) : undefined;
  const apiKey =
    credential &&
    "type" in credential &&
    credential.type === "api_key" &&
    "key" in credential &&
    typeof credential.key === "string"
      ? credential.key
      : undefined;
  const accessToken =
    typeof oauthCredential?.access === "string" && oauthCredential.access ? oauthCredential.access : apiKey;
  const region = credentialRegion(credential);

  if (context.signal?.aborted) return [];

  if (accessToken && context.allowNetwork && (context.force || isCacheStale(region))) {
    try {
      await updateKiroModelsCache(accessToken, region, oauthCredential?.profileArn);
    } catch (error) {
      // Serve the cached catalog when discovery fails.
      console.warn(`[pi-provider-kiro] Failed to refresh Kiro model catalog in ${region}: ${formatSafeError(error)}`);
    }
  }

  return getCachedModels(region);
}

/**
 * Host-driven catalog refresh. `oauth.modifyModels` only projects whatever the
 * cache already holds, so this is the path that actually fetches when the host
 * asks for a refresh or the cache has gone stale. The composer re-applies
 * `modifyModels` on top of the returned list, so region/profileArn projection
 * still happens here.
 *
 * Persistence uses the existing Kiro management file cache
 * (`updateKiroModelsCache` / `~/.kiro-management-models-cache.json`) rather than
 * `context.store`, so oauth/stream and host refresh share one catalog source.
 */
function refreshKiroModels(context: KiroRefreshModelsContext): Promise<KiroModel[]> {
  return refreshCatalog(context.credential ?? resolveLocalCredential(), context);
}

let startupCatalogRefresh: Promise<void> = Promise.resolve();

/**
 * The post-registration startup work the factory deliberately does not await.
 * Exposed so tests can observe discovery without racing it.
 */
export function whenStartupCatalogSettled(): Promise<void> {
  return startupCatalogRefresh;
}

/**
 * Synchronous by contract. A host resolves `api: "kiro-api"` the moment a chat
 * starts, and not every host awaits an async extension factory before then, so
 * awaiting catalog discovery here left `kiro-api` unregistered while cached
 * models were still offered in the picker — the first user message then crashed
 * with `No API provider registered for api: kiro-api`. Discovery is kicked off
 * afterwards and the host's `refreshModels` hook fills in the rest.
 */
export default function (pi: ExtensionAPI) {
  // Capture ctx for the custom TUI login component
  pi.on("session_start", async (_event, ctx) => {
    setExtensionContext(ctx);
  });

  // Opt-in footer that shows Kiro allowance used. Kept behind a settings flag and
  // wired through injectable seams so a usage hiccup can never disrupt a session.
  registerKiroUsageFooter(pi, {
    statusKey: "kiro-usage",
    loadConfig: loadKiroFooterConfig,
    resolveCredential: resolveOAuthCredential,
    fetchUsage: fetchKiroUsage,
  });

  // Opt-in tools over Kiro's cloud memory API. Off by default: the backend is
  // rolled out per user, so most accounts would only see a 403.
  registerKiroMemoryTools(pi, {
    loadConfig: loadKiroMemoryToolsConfig,
    resolveCredential: resolveMemoryCredential,
  });
  const credential = resolveLocalCredential();
  const streamSimple = createKiroStream(loadKiroUsageTracking());
  pi.registerProvider("kiro", {
    baseUrl: getKiroEndpoints("us-east-1").runtime,
    api: "kiro-api",
    apiKey: "$KIRO_API_KEY",
    // Seed with the on-disk catalog so hosts that list models right after startup
    // (e.g. RPC clients) see it before the async refresh below publishes.
    models: getCachedModels(credentialRegion(credential)),
    refreshModels: refreshKiroModels,
    oauth: {
      // Name reflects all supported auth methods: AWS Builder ID, Google, GitHub
      name: "Kiro (Builder ID / Google / GitHub)",
      login: loginKiro,
      refreshToken: refreshKiroToken,
      getApiKey: (cred: OAuthCredentials) => cred.access,
      getCliCredentials: getKiroCliCredentials,
      modifyModels: (models: Model<Api>[], cred: OAuthCredentials) => {
        const apiRegion = resolveApiRegion((cred as KiroCredentials).region);
        const cachedKiro = getCachedModels(apiRegion);
        const nonKiro = models.filter((m: Model<Api>) => m.provider !== "kiro");
        const credentialProfileArn = (cred as KiroCredentials).profileArn;
        const modifiedKiro = cachedKiro.map((m: Model<Api>) => ({
          ...m,
          baseUrl: getKiroEndpoints(apiRegion).runtime,
          kiroRegion: apiRegion,
          ...(credentialProfileArn ? { kiroProfileArn: credentialProfileArn } : {}),
        }));

        return [...nonKiro, ...modifiedKiro];
      },
      fetchUsage: fetchKiroUsage,
      // biome-ignore lint/suspicious/noExplicitAny: ProviderConfig.oauth doesn't include getCliCredentials but OAuthProviderInterface does
    } as any,
    streamSimple,
  });

  startupCatalogRefresh = refreshCatalog(credential, { allowNetwork: true })
    .then(() => {})
    .catch((error) => {
      console.warn(`[pi-provider-kiro] Kiro startup catalog discovery failed: ${formatSafeError(error)}`);
    });
}
