# pi-provider-kiro

**Unofficial.** This is a community provider, not a Kiro or AWS product. Before you sign in, check which tools your Kiro subscription covers: [Kiro pricing FAQ](https://kiro.dev/pricing/#with-which-tools-can-i-use-my-kiro-subscription).

A [pi](https://shittycodingagent.ai/) provider extension that connects pi to the **Kiro API** (AWS CodeWhisperer/Q), exposing **12 kiro-cli-verified models** through one provider surface.

## Why this exists

Kiro gives you a strong free model menu, but pi needs a provider that speaks Kiro's auth, model catalog, and streaming protocol cleanly. `pi-provider-kiro` handles that bridge, including:

- AWS Builder ID, IAM Identity Center, Google, GitHub, and enterprise external IdP (OIDC) login flows
- shared credentials from an existing `kiro-cli` session when available
- reasoning-aware streaming
- region-aware model filtering so pi only shows models your Kiro region can actually use

## Quick start

Install the provider:

```bash
pi install npm:pi-provider-kiro
```

Or install it globally with npm:

```bash
npm install -g pi-provider-kiro
```

Then log in from pi:

```text
/login kiro
```

The login flow supports:
- **AWS Builder ID** — native device-code flow, works well over SSH/remotes
- **Your organization** — IAM Identity Center start URL
- **Google** — social login via `kiro-cli`
- **GitHub** — social login via `kiro-cli`

If your organization uses an external identity provider (e.g. Okta) through Kiro, log in once with
`kiro-cli login` and the provider reuses that session — no separate pi login needed.

If you already use [kiro-cli](https://kiro.dev), the provider can reuse those credentials instead of forcing a second login.

## Models

| Family | Models | Context | Reasoning |
|--------|--------|---------|-----------|
| Claude Opus | `claude-opus-4-7`, `claude-opus-4-6` | 1M | ✓ |
| Claude Sonnet 4.6 | `claude-sonnet-4-6` | 1M | ✓ |
| Claude Sonnet 4.5 | `claude-sonnet-4-5` | 200K | ✓ |
| Claude Sonnet 4 | `claude-sonnet-4` | 200K | ✓ |
| Claude Haiku 4.5 | `claude-haiku-4-5` | 200K | ✗ |
| DeepSeek 3.2 | `deepseek-3-2` | 164K | ✓ |
| MiniMax | `minimax-m2-1`, `minimax-m2-5` | 196K | ✗ |
| GLM 5 | `glm-5` | 200K | ✓ |
| Qwen3 Coder | `qwen3-coder-next` | 256K | ✓ |
| Auto | `auto` | 1M | ✓ |

All listed models are free to use through Kiro.

## Usage

Once logged in, select any Kiro model in pi:

```text
/model claude-sonnet-4-6
```

Or let Kiro pick automatically:

```text
/model auto
```

Reasoning is automatically enabled for supported models. Use `/reasoning` to adjust the thinking budget.

### Estimated usage

Kiro reports an exact credit count for completed turns, but not a per-turn USD charge. It also currently omits the cache-read and cache-write fields modeled by its token-usage response. Both estimates are independently opt-in:

```json
{
  "pi-provider-kiro": {
    "usageTracking": {
      "estimateDollarValue": true,
      "estimateCacheUsage": true,
      "estimatedCacheTimeout": 300000
    }
  }
}
```

`estimateDollarValue` converts credits to an estimated USD-equivalent value for Pi usage dashboards. `usdPerCredit` defaults to Kiro's published add-on rate of `$0.04` per credit and may be overridden. The legacy `enabled: true` setting remains accepted as a deprecated alias for `estimateDollarValue: true`.

`estimateCacheUsage` conservatively reclassifies prompt tokens repeated from the previous successful turn in the same session as `cacheRead`. The first turn, large context reductions, idle gaps beyond `estimatedCacheTimeout`, and any response carrying real wire cache counters remain untouched. The timeout defaults to five minutes; set it to `0` to disable expiry. Estimated messages include `usage.cacheEstimated: true` so audits can distinguish estimates from provider-reported values.

These values are estimates, not wire truth, invoices, or confirmed marginal charges. Credits included in a subscription may have no marginal cost, and estimated cache usage does not prove that Kiro served a backend cache hit. Tracking is disabled by default, and invalid settings fail closed for the affected estimate. Pi's HTML session export currently recomputes component costs and may therefore show `$0`; cost dashboards and summaries that read `usage.cost.total` show the dollar-value estimate.

### Usage in the footer

Opt in to a compact allowance indicator in Pi's footer while a Kiro model is active:

```json
{
  "pi-provider-kiro": {
    "showUsageInFooter": true
  }
}
```

The badge shows the percent of your allowance **used** (e.g. `◆ Kiro 1%`), colored by consumption — comfortable below 70%, warning at 70%, and critical at 90%. It refreshes on session start, model switches, and after completed Kiro turns, throttled to avoid extra requests. It stays hidden for non-Kiro models, when no local Kiro credential is available, or if a usage lookup fails, and is disabled by default.

## Kiro cloud memory

Kiro keeps a per-user memory store in the cloud, behind the Kiro web service at
`app.kiro.dev`. This provider exposes it two ways: opt-in tools the model can
call, and a typed client for code. Both send your existing Kiro sign-in; there is
no separate login.

> **Availability.** The service only answers for accounts in Kiro's
> `enableRemoteMemorySync` rollout, which is currently limited. Every other
> account gets
> `403 ForbiddenException: enableRemoteMemorySync feature is not enabled for this user`
> (`KiroMemoryError` kind `forbidden`). There is no API to opt in.

### Tools

Add to `~/.pi/agent/settings.json`:

```json
{
  "pi-provider-kiro": {
    "memory": { "enabled": true }
  }
}
```

This registers four tools, whatever model is active:

| Tool | Does |
|---|---|
| `kiro_memory_save` | Create a memory, or replace one by `memoryId` |
| `kiro_memory_get` | Read one memory with its full content |
| `kiro_memory_list` | List memories newest first, optionally filtered by `query` |
| `kiro_memory_delete` | Delete a memory |

Optional keys: `namespace` (default `KNOWLEDGE`, the partition Kiro's own clients
sync) and `endpoint` (default `https://app.kiro.dev`; only that host and the
local loopback are accepted, because the endpoint receives your token).
The tools add no memories to the system prompt: the model reads them only by
calling a tool.

### Client

```ts
import { createKiroMemoryClient, KiroMemoryError } from "pi-provider-kiro";

const memory = createKiroMemoryClient({
  // Called per request, so a refreshed token is picked up.
  getCredential: () => ({
    access: creds.access, // Kiro OAuth access token from a sign-in (not a ksk_ API key)
    profileArn: creds.profileArn,
    authMethod: creds.authMethod, // "idc" | "desktop" | "external-idp"
    socialProvider: creds.socialProvider, // "google" | "github" for a desktop sign-in
  }),
});

const { memoryId } = await memory.put({
  content: "The user indents with tabs.",
  title: "Tabs",
  memoryType: "USER_PREFERENCE",
  scopes: ["Global"],
});
const stored = await memory.get(memoryId); // full record, including content
const { memories, version } = await memory.listAll(); // every active memory
const page = await memory.listChanges({ from: version }); // changes since then
await memory.delete(memoryId);

try {
  await memory.get("missing");
} catch (error) {
  if (error instanceof KiroMemoryError && error.kind === "notFound") {
    // also: forbidden, unauthorized, gone, conflict, invalid, throttled, unavailable
  }
}
```

What the service does and does not offer:

- Exactly four operations: `PutMemory`, `GetMemory`, `DeleteMemory`,
  `ListMemoryChanges`. There is no search and no server-side ranking;
  `listAll` reads the whole change stream and the `kiro_memory_list` tool filters
  locally.
- A memory belongs to the signed-in user. The service derives the user from the
  token; the client never sends a user id. `namespace` partitions one user's
  memories; `scopes` are tags and do not isolate anything.
- `put` with an existing `memoryId` replaces the whole record. A deleted id can
  never be reused (`conflict`). Without `memoryId` the service mints one.
- Limits: content up to 65,536 characters, title and summary 4,096, up to 50
  scopes and 50 metadata entries (string values only). The client checks these
  before sending, counting Unicode code points as the service model's Smithy
  `@length` does (an emoji is one character), so a request within the model is
  never refused locally. Ids and namespaces stay ASCII letters, digits and `-`.
- `listChanges` pages hold 100 to 1,000 changes (`maxResults`; the service
  defaults to 500). Each page must answer the request that was sent: it echoes
  `from` (absent on a full sync), a concrete `to` comes back unchanged, and a
  full sync holds only `ADD` changes. `listAll` does a full sync, follows
  `nextToken` to the end, and refuses a listing that does not answer that
  request or match the service model (including a repeated `nextToken`), rather
  than returning part of it with a `version` that would skip what it missed.
- `notFound` (the empty listing of a user who never wrote a memory, and a
  missing memory on `get`), `gone` and `conflict` are reported only for the
  service's own error, and only where the service model puts it: on an
  operation that declares that error, at the HTTP status the model binds it to.
  Anything else — a bare 404, 409 or 410 from a proxy or wrong route, a
  modeled name on the wrong status (such as a not-found on a 500), or on an
  operation that does not declare it — is `unavailable`, never an empty listing
  or a completed delete. `delete` succeeds only on the service's empty success
  answer, which it also gives for a memory already deleted or never written.
- Responses are read strictly: a required member that is missing, or any
  member with the wrong shape (including an explicit `null` where the model
  omits an optional member), fails the whole call as `unavailable`.
- Calls check their arguments at run time, so JavaScript callers get
  `KiroMemoryError` kind `invalid` (with nothing sent) for a non-object input or
  options, a non-string list entry, a non-string `retiredReason`, a `signal`
  that is not an `AbortSignal`, or client options of the wrong type. Inputs and
  options are copied once before they are checked, and a getter or proxy that
  throws while being read is reported as `invalid` rather than rethrown.
- The memory service requires an identity provider, so it needs a person's
  sign-in (IAM Identity Center, Builder ID, Google, GitHub or an external IdP).
  A `ksk_` API key (`KIRO_API_KEY`) carries none and is refused locally.
- The credential is checked before anything is sent, and refused
  (`unauthorized`) rather than guessed at: every field it supplies must be a
  string, `authMethod` must be `idc`, `desktop` or `external-idp` (an absent
  one means IAM Identity Center), and `socialProvider` must be `google` or
  `github` on a `desktop` sign-in only. IAM Identity Center and external IdP
  sign-ins need `profileArn`: the service identifies those users from it. The
  memory tools look the profile up the way model requests do
  (`KIRO_PROFILE_ARN`, else the account's profile list) when the stored
  sign-in has none.
- A Google or GitHub sign-in must say which one (`socialProvider`), because the
  service requires the identity provider. The provider's Web Login and
  `kiro-cli`'s social login both record it from the sign-in portal's answer, and
  token refresh keeps it. A desktop credential saved before this version has
  none and is refused locally; sign in again. A sign-in that names no provider
  is never stored over `kiro-cli`'s saved social session, so it cannot pick up
  an earlier sign-in's provider. A token refresh (of any sign-in kind) is
  written back only over the session it was refreshed from, as one
  compare-and-swap, so a refresh that finishes after a newer login (or races
  one) never replaces it.
- Responses are read as the service's own CBOR only: the body must be a
  CBOR map (a byte string, list, tag or anything else is `unavailable`, never
  an empty success), and map keys such as `__proto__` are kept as ordinary
  entries in both directions. Text is returned exactly as sent, a leading
  U+FEFF included. Every member is held to the length and count the service
  model declares (content up to 65,536 characters, 50 scopes, 50 metadata
  entries, and so on, counted in Unicode code points as Smithy counts them);
  a response outside those bounds is `unavailable`.
- Only the credential's, the options' and each request's own fields are read,
  and the same holds for the stored sign-ins the memory tools use (pi's
  `auth.json`, `kiro-cli`'s token rows and the Kiro IDE's token file).
  A value inherited from a prototype (including a polluted `Object.prototype`)
  never names the identity provider, profile, namespace or endpoint. A blank
  access token is no credential, and a blank profile ARN is none.
- When the call's `signal` aborts, the call rejects with the signal's
  `reason`, never with whatever network or body error happened at the same
  time. It is checked before any work and after every await, by whichever
  function awaited: nested helpers, each public method as it resumes, and each
  memory tool as it resumes from the client. So an aborted call never sends a
  request after the abort and never reports a result or a later error, even when
  the credential source, fetch or body reader ignores the signal.
- Error messages carry the HTTP status and, when it is an error the service
  model declares, its name; `errorType` is set only when that error is the
  operation's own at its own status. Any other error name (from the body or a
  header) is left out. The service's own message is shown only when it is one
  of a few fixed texts (such as the rollout refusal above); any other service
  text may echo the request, so it is left out. Messages never include the
  token, the profile ARN or memory content, and a `KiroMemoryError` keeps no
  `cause`: a transport or credential failure is named only by well-known error
  names and system codes (e.g. `TypeError, ECONNREFUSED`), read without letting
  a hostile value's getters throw.

The operations and their limits come from the model of Kiro's web service
(`KiroWebBearerService`, Smithy RPCv2 CBOR), the same API Kiro Agent's memory
sync uses.

## Retry Behavior

Generic transient retries such as HTTP `429` and `5xx` are handled by `pi-coding-agent` at the session layer.

This provider only keeps local recovery for Kiro-specific cases:
- `403` auth races, where it can refresh credentials from `kiro-cli`
- first-token / stalled-stream recovery
- empty-stream retries
- non-retryable Kiro body markers like `MONTHLY_REQUEST_COUNT` and `INSUFFICIENT_MODEL_CAPACITY`

The reason codes this provider classifies on are published from the package
entry point, so consumers can interpret a code without hardcoding their own copy
of the literals:

```ts
import {
  KIRO_REASON_CODES,
  isCapacityError,
  isNonRetryableBodyError,
  isTooBigError,
} from "pi-provider-kiro";

isTooBigError(400, body); // size rejection → safe to compact and retry
isCapacityError(body); // transient capacity → safe to retry as-is
isNonRetryableBodyError(body); // hard quota → do not retry
```

These are Kiro's own codes, not a provider taxonomy: mapping them to your own
semantics is the consumer's job.

One caveat for consumers outside pi: the entry point is the whole provider, so
importing it loads modules that import pi's host packages
(`@earendil-works/pi-ai`, `-pi-coding-agent`, `-pi-tui`). They are declared as
optional peer dependencies — present already wherever this runs as a pi
extension, but a standalone project must install them itself or the import fails
with `ERR_MODULE_NOT_FOUND`. The types resolve without them under the usual
`skipLibCheck`.

## Development

```bash
npm run build       # Compile TypeScript
npm run check       # Type check (no emit)
npm test            # Run the Vitest suite
npm run test:watch  # Watch mode
```

## Architecture

The extension is organized as one feature per file:

```
src/
├── index.ts            # Extension registration
├── models.ts           # 12 model definitions + ID resolution
├── oauth.ts            # Multi-provider auth (Builder ID / Google / GitHub)
├── kiro-cli.ts         # kiro-cli credential sharing
├── transform.ts        # Message format conversion
├── history.ts          # Conversation history management
├── thinking-parser.ts  # Streaming <thinking> tag parser
├── token-type.ts       # `tokentype` header for external IdP bearer tokens
├── event-parser.ts     # Kiro stream event parser
└── stream.ts           # Main streaming orchestrator
```

See [AGENTS.md](AGENTS.md) for detailed development guidance and [.agents/summary/](/.agents/summary/index.md) for full architecture documentation.

## License

MIT
