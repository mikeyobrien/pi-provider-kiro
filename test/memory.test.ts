import { inspect } from "node:util";
import { cbor } from "@smithy/core/cbor";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKiroMemoryClient,
  KIRO_MEMORY_LIMITS,
  type KiroMemoryCredential,
  KiroMemoryError,
  kiroMemoryIdpHeader,
  resolveKiroMemoryEndpoint,
} from "../src/memory.js";

// Made-up namespaces: the client must match whatever its model names, not any one service's spelling.
vi.mock("../src/memory-model.js", () => ({
  MEMORY_SERVICE_NAMESPACE: "example.memoryservice",
  MEMORY_VALIDATION_NAMESPACE: "example.validation",
}));

import { BUILDER_ID_PROFILE_ARN } from "../src/oauth.js";

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST";
const TOKEN = "test-access-token-SECRET";
const IDC: KiroMemoryCredential = { access: TOKEN, profileArn: PROFILE_ARN, authMethod: "idc" };

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function cborResponse(status: number, body: unknown): Response {
  return new Response(cbor.serialize(body) as Uint8Array<ArrayBuffer>, {
    status,
    headers: { "content-type": "application/cbor", "smithy-protocol": "rpc-v2-cbor" },
  });
}

/** The error body shape the service returns: a namespaced `__type` and a message. */
function serviceError(status: number, name: string, message: string, namespace = "example.memoryservice"): Response {
  return cborResponse(status, { __type: `${namespace}#${name}`, message });
}

function decodeRequest(init: RequestInit | undefined): Record<string, unknown> {
  return cbor.deserialize(init?.body as Uint8Array) as Record<string, unknown>;
}

/**
 * A stand-in for the BFF memory operations that keeps state per caller token,
 * so a round trip exercises real request encoding, response decoding and the
 * service's documented semantics (upsert by clientToken, 409 on a deleted id,
 * 404 view before first write, soft delete visible as REMOVE). It enforces the
 * server's contract as well: every memory operation requires `X-Kiro-Idp`
 * (`requireIdp()`, which an API key never satisfies), and `maxResults` must be
 * 100–1000. `serverPageSize` caps a page below what the caller asked for, as
 * the service may, so paging is exercised without hundreds of memories.
 */
function fakeBff(options: { serverPageSize?: number } = {}) {
  type Row = { memory: Record<string, unknown>; status: "active" | "retired"; version: number };
  const users = new Map<string, Map<string, Row>>();
  const captured: Captured[] = [];
  let clock = 1_790_000_000_000;
  let version = 0;
  let minted = 0;

  const fetch = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = init?.headers as Record<string, string>;
    const body = decodeRequest(init);
    captured.push({ url, headers, body });
    const user = headers.Authorization;
    if (!headers["X-Kiro-Idp"]) {
      return serviceError(401, "UnauthorizedException", "Identity provider is required");
    }
    const store = users.get(user) ?? new Map<string, Row>();
    users.set(user, store);
    const op = url.split("/").pop();
    const ns = String(body.namespace);
    const key = (id: string) => `${ns}/${id}`;

    if (op === "PutMemory") {
      const id = (body.clientToken as string | undefined) ?? `0199-minted-${++minted}`;
      const existing = store.get(key(id));
      if (existing?.status === "retired") return serviceError(409, "ConflictException", "memory was deleted");
      clock += 1000;
      const { clientToken: _ignored, ...fields } = body;
      store.set(key(id), {
        memory: {
          ...fields,
          memoryId: id,
          memoryType: fields.memoryType ?? "SEMANTIC",
          createdAt: (existing?.memory.createdAt as number) ?? clock,
          updatedAt: clock,
        },
        status: "active",
        version: ++version,
      });
      return cborResponse(200, { memoryId: id });
    }
    if (op === "GetMemory") {
      const row = store.get(key(String(body.memoryId)));
      if (!row || row.status !== "active") return serviceError(404, "ResourceNotFoundException", "Memory not found");
      return cborResponse(200, { memory: { ...row.memory, status: "active" } });
    }
    if (op === "DeleteMemory") {
      const row = store.get(key(String(body.memoryId)));
      if (row) {
        row.status = "retired";
        row.version = ++version;
      }
      return cborResponse(200, {});
    }
    if (op === "ListMemoryChanges") {
      const requested = body.maxResults as number | undefined;
      if (requested !== undefined && (requested < 100 || requested > 1000)) {
        return serviceError(400, "BadRequestException", "maxResults out of range");
      }
      const rows = [...store.entries()].filter(([k]) => k.startsWith(`${ns}/`)).map(([, row]) => row);
      if (rows.length === 0) return serviceError(404, "ResourceNotFoundException", "No versions");
      const active = rows.filter((row) => row.status === "active");
      const pageSize = Math.min(requested ?? 500, options.serverPageSize ?? Number.POSITIVE_INFINITY);
      const start = body.nextToken ? Number(body.nextToken) : 0;
      const slice = active.slice(start, start + pageSize);
      const next = start + pageSize < active.length ? String(start + pageSize) : undefined;
      return cborResponse(200, {
        namespace: ns,
        to: `v${version}`,
        changes: slice.map((row) => {
          const { namespace: _ns, createdAt: _ca, sessionId: _sid, ...entry } = row.memory;
          return { type: "ADD", memoryId: row.memory.memoryId, changedAt: row.memory.updatedAt, memory: entry };
        }),
        ...(next ? { nextToken: next } : {}),
      });
    }
    return serviceError(400, "BadRequestException", "unknown operation");
  });
  return { fetch, captured, users };
}

afterEach(() => {
  delete process.env.KIRO_MEMORY_ENDPOINT;
  vi.restoreAllMocks();
});

/**
 * Assert that nothing secret survives anywhere a logged error would show it:
 * Node's inspector (which prints nested causes), JSON, and String().
 */
function expectNoSecrets(error: unknown, extra: readonly string[] = []): void {
  const rendered = [inspect(error, { depth: 10 }), JSON.stringify(error), String(error)].join("\n");
  for (const secret of [TOKEN, PROFILE_ARN, "PRIVATE-MEMORY-BODY", ...extra]) expect(rendered).not.toContain(secret);
}

describe("Kiro memory client: round trip", () => {
  it("stores a memory, reads it back, finds it in a listing, and deletes it", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    const { memoryId } = await client.put({
      content: "The user indents with tabs.",
      title: "Tabs",
      summary: "Prefers tabs",
      memoryType: "USER_PREFERENCE",
      scopes: ["Global"],
      metadata: { source: "pi" },
      memoryId: "pi-test-tabs",
    });
    expect(memoryId).toBe("pi-test-tabs");

    const memory = await client.get(memoryId);
    expect(memory).toMatchObject({
      memoryId: "pi-test-tabs",
      namespace: "KNOWLEDGE",
      content: "The user indents with tabs.",
      title: "Tabs",
      memoryType: "USER_PREFERENCE",
      scopes: ["Global"],
      metadata: { source: "pi" },
      status: "active",
    });
    expect(typeof memory.createdAt).toBe("number");

    const listed = await client.listAll();
    expect(listed.memories.map((entry) => entry.memoryId)).toEqual(["pi-test-tabs"]);
    expect(listed.version).toMatch(/^v\d+$/);

    await client.delete(memoryId);
    await expect(client.get(memoryId)).rejects.toMatchObject({ kind: "notFound", status: 404 });
    // The service keeps a deleted id: reusing it is refused for good.
    await expect(client.put({ content: "again", memoryId })).rejects.toMatchObject({ kind: "conflict", status: 409 });
  });

  it("lets the service mint an id when none is given", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    const { memoryId } = await client.put({ content: "minted" });

    expect(memoryId).toMatch(/^0199-minted-/);
    expect(bff.captured[0].body).not.toHaveProperty("clientToken");
  });

  it("pages a listing until the last page", async () => {
    const bff = fakeBff({ serverPageSize: 2 });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });
    for (let i = 0; i < 5; i++) await client.put({ content: `m${i}`, memoryId: `m-${i}` });

    const first = await client.listChanges({ maxResults: 100 });
    expect(first.changes).toHaveLength(2);
    expect(first.nextToken).toBe("2");

    const pagesBefore = bff.captured.length;
    const all = [];
    let token: string | undefined;
    do {
      const page = await client.listChanges({ maxResults: 1000, nextToken: token });
      all.push(...page.changes);
      token = page.nextToken;
    } while (token);
    expect(all.map((change) => change.memoryId)).toEqual(["m-0", "m-1", "m-2", "m-3", "m-4"]);
    expect(bff.captured.length - pagesBefore).toBe(3);

    const listed = await client.listAll();
    expect(listed.memories.map((memory) => memory.memoryId)).toEqual(["m-0", "m-1", "m-2", "m-3", "m-4"]);
  });

  it("reads a user with no memory view yet as an empty listing", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    await expect(client.listAll()).resolves.toEqual({ memories: [] });
    await expect(client.listChanges()).rejects.toMatchObject({ kind: "notFound" });
  });

  it("refuses a full listing that holds a REMOVE, since a full sync carries every memory as an ADD only", async () => {
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        namespace: "KNOWLEDGE",
        to: "v9",
        changes: [
          { type: "ADD", memoryId: "a", changedAt: 1, memory: { memoryId: "a", updatedAt: 1, content: "A" } },
          { type: "ADD", memoryId: "b", changedAt: 2, memory: { memoryId: "b", updatedAt: 2, content: "B" } },
          { type: "REMOVE", memoryId: "a", changedAt: 3 },
        ],
      }),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.listAll().catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "unavailable", operation: "ListMemoryChanges" });
    expect(error.message).toContain("full sync holds a change other than ADD");
  });

  it("keeps memories of different callers apart", async () => {
    const bff = fakeBff();
    const alice = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });
    const bob = createKiroMemoryClient({
      getCredential: () => ({ ...IDC, access: "bob-token" }),
      fetch: bff.fetch as typeof fetch,
    });

    await alice.put({ content: "alice only", memoryId: "shared-id" });

    await expect(bob.get("shared-id")).rejects.toMatchObject({ kind: "notFound" });
    // The client never sends a user id: identity is the bearer token alone.
    for (const request of bff.captured) {
      expect(Object.keys(request.body)).not.toContain("userId");
    }
  });
});

describe("Kiro memory client: wire format", () => {
  it("posts RPCv2 CBOR to the bearer service operation path with identity headers", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    await client.put({ content: "c", memoryId: "id-1", topic: "t" });

    const [request] = bff.captured;
    expect(request.url).toBe("https://app.kiro.dev/service/KiroWebBearerService/operation/PutMemory");
    expect(request.headers).toMatchObject({
      "smithy-protocol": "rpc-v2-cbor",
      "Content-Type": "application/cbor",
      Accept: "application/cbor",
      Authorization: `Bearer ${TOKEN}`,
      "X-Kiro-Idp": "AWSIdC",
      "X-Kiro-Profile-Arn": PROFILE_ARN,
    });
    expect(request.headers).not.toHaveProperty("TokenType");
    expect(request.body).toEqual({ namespace: "KNOWLEDGE", content: "c", clientToken: "id-1", topic: "t" });
  });

  it("sends the configured namespace, and a per-call namespace over it", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: bff.fetch as typeof fetch,
      namespace: "pi-tests",
    });

    await client.put({ content: "c" });
    await client.put({ content: "c", namespace: "other-ns" });

    expect(bff.captured.map((request) => request.body.namespace)).toEqual(["pi-tests", "other-ns"]);
  });

  it("decodes epoch millis that CBOR returns as bigint", async () => {
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        memory: {
          memoryId: "x",
          namespace: "KNOWLEDGE",
          content: "body",
          status: "active",
          createdAt: 1_792_541_580_123n,
          updatedAt: 1_792_541_580_456n,
        },
      }),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const memory = await client.get("x");

    expect(memory.createdAt).toBe(1_792_541_580_123);
    expect(memory.updatedAt).toBe(1_792_541_580_456);
  });

  it("re-reads the credential on every request", async () => {
    const bff = fakeBff();
    let token = "first";
    const client = createKiroMemoryClient({
      getCredential: () => ({ ...IDC, access: token }),
      fetch: bff.fetch as typeof fetch,
    });

    await client.put({ content: "a" });
    token = "second";
    await client.put({ content: "b" });

    expect(bff.captured.map((request) => request.headers.Authorization)).toEqual(["Bearer first", "Bearer second"]);
  });

  it("succeeds deleting a memory the service does not hold, which it answers with an empty success", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    await expect(client.delete("never-written")).resolves.toBeUndefined();
  });

  it("does not read a not-found answer to DeleteMemory as a completed delete: the model declares none for it", async () => {
    const fetch = vi.fn(async () => serviceError(404, "ResourceNotFoundException", "not found"));
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.delete("gone")).rejects.toMatchObject({
      kind: "unavailable",
      status: 404,
      errorType: undefined,
    });
  });

  it("fails a DeleteMemory success that is not the model's empty structure", async () => {
    const fetch = vi.fn(async () => cborResponse(200, ["not", "a", "structure"]));
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.delete("x")).rejects.toMatchObject({ kind: "unavailable", operation: "DeleteMemory" });
  });

  it.each([
    ["a 204", () => new Response(null, { status: 204 })],
    [
      "a 204 marked as the protocol",
      () => new Response(null, { status: 204, headers: { "smithy-protocol": "rpc-v2-cbor" } }),
    ],
    ["an unmarked empty 200", () => new Response(null, { status: 200 })],
    ["an unmarked CBOR 200", () => new Response(cbor.serialize({}) as Uint8Array<ArrayBuffer>, { status: 200 })],
  ])("does not read %s as a completed delete or an answer", async (_label, respond) => {
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: vi.fn(async () => respond()) as typeof fetch,
    });

    await expect(client.delete("x")).rejects.toMatchObject({ kind: "unavailable" });
    await expect(client.put({ content: "c" })).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("does not trust a modeled error body that is not marked as the service's protocol", async () => {
    const forged = () =>
      new Response(
        cbor.serialize({
          __type: "example.memoryservice#ResourceNotFoundException",
        }) as Uint8Array<ArrayBuffer>,
        { status: 404 },
      );
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: vi.fn(async () => forged()) as typeof fetch,
    });

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable", status: 404, errorType: undefined });
  });
});

describe("Kiro memory client: status codes without the service's error shape", () => {
  // A proxy, load balancer or wrong route answers with these. They say nothing about memory state.
  const unmodeled: Array<[string, () => Response]> = [
    [
      "an HTML 404",
      () => new Response("<html>Not Found</html>", { status: 404, headers: { "content-type": "text/html" } }),
    ],
    ["an empty 404", () => new Response(null, { status: 404 })],
    ["a CBOR 404 with no error type", () => cborResponse(404, { message: "no route" })],
    [
      "a 404 naming the type only in a header",
      () => new Response("x", { status: 404, headers: { "x-amzn-errortype": "ResourceNotFoundException" } }),
    ],
  ];

  it.each(unmodeled)("does not read %s as an empty listing", async (_label, respond) => {
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: vi.fn(async () => respond()) as typeof fetch,
    });

    const error = (await client.listAll().catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ kind: "unavailable", status: 404 });
  });

  it.each(unmodeled)("does not read %s as a completed delete", async (_label, respond) => {
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: vi.fn(async () => respond()) as typeof fetch,
    });

    await expect(client.delete("x")).rejects.toMatchObject({ kind: "unavailable", status: 404 });
  });

  it.each([
    [409, "conflict"],
    [410, "gone"],
  ])("reports a bare %i as unavailable, not %s", async (status) => {
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: vi.fn(async () => new Response("<html/>", { status })) as typeof fetch,
    });

    await expect(client.listChanges()).rejects.toMatchObject({ kind: "unavailable", status });
  });

  it("still maps bare generic statuses that carry no memory meaning", async () => {
    for (const [status, kind] of [
      [401, "unauthorized"],
      [403, "forbidden"],
      [429, "throttled"],
      [400, "invalid"],
    ] as const) {
      const client = createKiroMemoryClient({
        getCredential: () => IDC,
        fetch: vi.fn(async () => new Response("x", { status })) as typeof fetch,
      });
      await expect(client.get("x")).rejects.toMatchObject({ kind, status });
    }
  });
});

describe("Kiro memory client: identity headers from each sign-in", () => {
  it("sends X-Kiro-Idp from the provider's own Web Login credential", async () => {
    // Shape produced by runSocialLoginFlow for a Google sign-in (login_option=google).
    const webLogin = {
      refresh: "r|desktop",
      access: TOKEN,
      expires: Date.now() + 3_600_000,
      clientId: "",
      clientSecret: "",
      region: "us-east-1",
      authMethod: "desktop" as const,
      profileArn: PROFILE_ARN,
      socialProvider: "google",
    };
    const bff = fakeBff();
    const client = createKiroMemoryClient({ getCredential: () => webLogin, fetch: bff.fetch as typeof fetch });

    await client.put({ content: "c" });

    expect(bff.captured[0].headers["X-Kiro-Idp"]).toBe("Google");
  });
});

describe("Kiro memory client: identity headers", () => {
  it.each([
    ["an organization's IdC", { access: "t", authMethod: "idc", profileArn: PROFILE_ARN }, "AWSIdC"],
    ["Builder ID by profile", { access: "t", authMethod: "idc", profileArn: BUILDER_ID_PROFILE_ARN }, "BuilderId"],
    [
      "Builder ID by start URL",
      { access: "t", authMethod: "idc", startUrl: "https://view.awsapps.com/start" },
      "BuilderId",
    ],
    ["external IdP", { access: "t", authMethod: "external-idp", profileArn: PROFILE_ARN }, "ExternalOIDC"],
    ["Google social", { access: "t", authMethod: "desktop", socialProvider: "google" }, "Google"],
    ["GitHub social", { access: "t", authMethod: "desktop", socialProvider: "GitHub" }, "Github"],
    ["social with unknown provider", { access: "t", authMethod: "desktop" }, undefined],
    ["API key", { access: "ksk_abc", authMethod: "apikey" }, undefined],
  ] as const)("names %s as %s", (_label, credential, expected) => {
    expect(kiroMemoryIdpHeader(credential as KiroMemoryCredential)).toBe(expected);
  });

  it("refuses an API key locally, without sending it, because the service requires an identity provider", async () => {
    const fetch = vi.fn();
    const client = createKiroMemoryClient({
      getCredential: () => ({ access: "ksk_fake", authMethod: "apikey", profileArn: PROFILE_ARN }),
      fetch: fetch as typeof globalThis.fetch,
    });

    const error = (await client.put({ content: "c" }).catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "unauthorized", operation: "PutMemory", status: undefined });
    expect(error.message).toContain("API key");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("matches the server contract: a request without X-Kiro-Idp is answered 401", async () => {
    // The fake enforces requireIdp() the way the service does. Sending what the
    // removed API-key path sent (TokenType API_KEY, no IdP) is refused there.
    const bff = fakeBff();
    const response = await bff.fetch("https://app.kiro.dev/service/KiroWebBearerService/operation/GetMemory", {
      method: "POST",
      headers: { Authorization: "Bearer ksk_fake", TokenType: "API_KEY" },
      body: cbor.serialize({ namespace: "KNOWLEDGE", memoryId: "x" }) as Uint8Array<ArrayBuffer>,
    });
    expect(response.status).toBe(401);
  });

  it("marks an external IdP token with TokenType EXTERNAL_IDP", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({
      getCredential: () => ({ access: "t", authMethod: "external-idp", profileArn: PROFILE_ARN }),
      fetch: bff.fetch as typeof fetch,
    });

    await client.put({ content: "c" });

    expect(bff.captured[0].headers).toMatchObject({ "X-Kiro-Idp": "ExternalOIDC", TokenType: "EXTERNAL_IDP" });
  });

  it("refuses locally, without sending the token, when the sign-in's provider cannot be named", async () => {
    const fetch = vi.fn();
    const client = createKiroMemoryClient({
      getCredential: () => ({ access: TOKEN, authMethod: "desktop" }),
      fetch: fetch as typeof globalThis.fetch,
    });

    await expect(client.put({ content: "c" })).rejects.toMatchObject({ kind: "unauthorized" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses without a credential", async () => {
    const fetch = vi.fn();
    const client = createKiroMemoryClient({ getCredential: () => undefined, fetch: fetch as typeof globalThis.fetch });

    await expect(client.get("x")).rejects.toMatchObject({ name: "KiroMemoryError", kind: "unauthorized" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses when the credential source throws, keeping none of its error", async () => {
    const cause = Object.assign(new Error(`refresh failed for Bearer ${TOKEN} ${PROFILE_ARN} PRIVATE-MEMORY-BODY`), {
      cause: new Error(`nested ${TOKEN}`),
    });
    const client = createKiroMemoryClient({
      getCredential: () => Promise.reject(cause),
      fetch: vi.fn() as typeof fetch,
    });

    const error = (await client.get("x").catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ kind: "unauthorized" });
    expect(error.cause).toBeUndefined();
    expect(error.message).toContain("(Error)");
    expectNoSecrets(error);
  });
});

describe("Kiro memory client: errors", () => {
  type Call = (client: ReturnType<typeof createKiroMemoryClient>) => Promise<unknown>;
  const calls: Record<string, Call> = {
    PutMemory: (m) => m.put({ content: "c" }),
    GetMemory: (m) => m.get("x"),
    DeleteMemory: (m) => m.delete("x"),
    ListMemoryChanges: (m) => m.listChanges(),
  };
  const failingWith = (response: () => Response) =>
    createKiroMemoryClient({ getCredential: () => IDC, fetch: vi.fn(async () => response()) as typeof fetch });

  it.each([
    [403, "ForbiddenException", "enableRemoteMemorySync feature is not enabled for this user", "forbidden", true],
    [423, "AccountSuspendedException", "suspended", "forbidden", false],
    [401, "UnauthorizedException", "Authentication required or profile is invalid.", "unauthorized", true],
    [404, "ResourceNotFoundException", "Memory not found", "notFound", false],
    [400, "BadRequestException", "Invalid identity provider value", "invalid", true],
    [429, "ThrottlingException", "slow down", "throttled", false],
    [500, "InternalFailureException", "boom", "unavailable", false],
    [503, "ServiceUnavailableException", "later", "unavailable", false],
  ] as const)("maps GetMemory's %i %s to %s", async (status, name, message, kind, messageShown) => {
    const error = (await failingWith(() => serviceError(status, name, message))
      .get("x")
      .catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ operation: "GetMemory", kind, status, errorType: name });
    // Only fixed service texts this client knows are shown; any other text may echo the request.
    expect(error.message).toBe(`Kiro memory GetMemory failed: ${status} ${name}${messageShown ? `: ${message}` : ""}`);
  });

  it.each([
    ["PutMemory", 409, "ConflictException", "conflict"],
    ["ListMemoryChanges", 404, "ResourceNotFoundException", "notFound"],
    ["ListMemoryChanges", 410, "MemoryVersionGoneException", "gone"],
  ] as const)("maps %s's own %i %s to %s", async (operation, status, name, kind) => {
    const error = (await calls[operation](failingWith(() => serviceError(status, name, "m"))).catch(
      (e: unknown) => e,
    )) as KiroMemoryError;

    expect(error).toMatchObject({ operation, kind, status, errorType: name });
  });

  // The kinds that carry operation meaning, each answered where the model does not put it: at the wrong
  // status, or on an operation that does not declare it. None may yield that kind, and none is the
  // service's word, so `errorType` stays unset.
  const misplaced: Array<[string, string, number, string]> = [
    ["GetMemory", "ResourceNotFoundException", 500, "wrong status"],
    ["GetMemory", "ResourceNotFoundException", 410, "wrong status"],
    ["ListMemoryChanges", "ResourceNotFoundException", 500, "wrong status"],
    ["ListMemoryChanges", "ResourceNotFoundException", 400, "wrong status"],
    ["DeleteMemory", "ResourceNotFoundException", 404, "not declared"],
    ["DeleteMemory", "ResourceNotFoundException", 500, "not declared"],
    ["PutMemory", "ResourceNotFoundException", 404, "not declared"],
    ["ListMemoryChanges", "MemoryVersionGoneException", 404, "wrong status"],
    ["ListMemoryChanges", "MemoryVersionGoneException", 500, "wrong status"],
    ["GetMemory", "MemoryVersionGoneException", 410, "not declared"],
    ["DeleteMemory", "MemoryVersionGoneException", 410, "not declared"],
    ["PutMemory", "ConflictException", 500, "wrong status"],
    ["PutMemory", "ConflictException", 400, "wrong status"],
    ["GetMemory", "ConflictException", 409, "not declared"],
    ["DeleteMemory", "ConflictException", 409, "not declared"],
    ["ListMemoryChanges", "ConflictException", 409, "not declared"],
    ["GetMemory", "ForbiddenException", 500, "wrong status"],
    ["GetMemory", "UnauthorizedException", 403, "wrong status"],
    ["GetMemory", "ThrottlingException", 400, "wrong status"],
    ["GetMemory", "BadRequestException", 404, "wrong status"],
  ];

  it.each(misplaced)("reports %s answering %s on %i (%s) as unavailable", async (operation, name, status) => {
    const error = (await calls[operation](failingWith(() => serviceError(status, name, "m"))).catch(
      (e: unknown) => e,
    )) as KiroMemoryError;

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ operation, kind: "unavailable", status, errorType: undefined });
  });

  it("does not read a not-found on a server fault as an empty listing, nor a delete as done", async () => {
    // The reviewer's reproducer: HTTP 500 whose body names ResourceNotFoundException.
    const client = failingWith(() => serviceError(500, "ResourceNotFoundException", "x"));

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable", status: 500 });
    await expect(client.delete("x")).rejects.toMatchObject({ kind: "unavailable", status: 500 });
  });

  it("does not trust a modeled name from another namespace", async () => {
    const client = failingWith(() => serviceError(404, "ResourceNotFoundException", "x", "com.example.other"));

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable", errorType: undefined });
    await expect(client.get("x")).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("accepts a modeled name without its namespace, which RPCv2 allows", async () => {
    const client = failingWith(() => cborResponse(404, { __type: "ResourceNotFoundException" }));

    await expect(client.listAll()).resolves.toEqual({ memories: [] });
  });

  it("reports an error type this client does not know as unavailable, naming neither it nor its status meaning", async () => {
    for (const status of [400, 401, 403, 404, 429, 500]) {
      const error = (await failingWith(() => serviceError(status, "SomethingNewException", "new"))
        .get("x")
        .catch((e: unknown) => e)) as KiroMemoryError;
      expect(error).toMatchObject({ kind: "unavailable", status, errorType: undefined });
      expect(error.message).toBe(`Kiro memory GetMemory failed: ${status}`);
    }
  });

  it("reads the framework validation error shape as invalid", async () => {
    // An invalid namespace answers with the framework's ValidationException, in its own namespace.
    const fetch = vi.fn(async () =>
      cborResponse(400, { __type: "example.validation#ValidationException", message: "1 validation error" }),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.get("x")).rejects.toMatchObject({ kind: "invalid", errorType: "ValidationException" });
  });

  it("falls back to the status when the error body is not CBOR", async () => {
    // Captured live: an unknown X-Kiro-Idp value answers 400 with an XML body.
    const fetch = vi.fn(
      async () =>
        new Response("<BadRequestException><Message>Invalid identity provider value</Message></BadRequestException>", {
          status: 400,
        }),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.get("x")).rejects.toMatchObject({ kind: "invalid", status: 400 });
  });

  it("never puts the bearer token or memory content in an error message", async () => {
    const fetch = vi.fn(async () =>
      serviceError(500, "InternalFailureException", `echo Bearer ${TOKEN} ${PROFILE_ARN}`),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.put({ content: "PRIVATE-MEMORY-BODY" }).catch((e: unknown) => e)) as Error;

    expect(error.message).toBe("Kiro memory PutMemory failed: 500 InternalFailureException");
    expectNoSecrets(error);
  });

  it.each([
    [
      400,
      "ValidationException",
      "Value 'PRIVATE-MEMORY-BODY' at 'content' failed to satisfy constraint",
      "example.validation",
    ],
    [409, "ConflictException", "memory PRIVATE-MEMORY-BODY was deleted", undefined],
    [500, "InternalFailureException", "could not store PRIVATE-MEMORY-BODY", undefined],
  ])("leaves out a %i %s message that echoes the request", async (status, name, message, namespace) => {
    const fetch = vi.fn(async () => serviceError(status, name, message, namespace));
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.put({ content: "PRIVATE-MEMORY-BODY" }).catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error.message).toBe(`Kiro memory PutMemory failed: ${status} ${name}`);
    expectNoSecrets(error);
  });

  it("does not show a known fixed message carried by an error that is not this operation's", async () => {
    const error = (await failingWith(() =>
      serviceError(500, "ForbiddenException", "enableRemoteMemorySync feature is not enabled for this user"),
    )
      .get("x")
      .catch((e: unknown) => e)) as KiroMemoryError;

    expect(error.message).not.toContain("enableRemoteMemorySync");
  });

  // Identifier syntax is not a secrecy boundary: a planted secret spelled like an error name or code must
  // never be repeated, whichever field carries it.
  const IDENT_SECRETS = ["PRIVATE_MEMORY_BODY", "SECRET123", "PRIVATE-MEMORY-BODY"];

  it.each([
    ["the body's __type", () => cborResponse(500, { __type: "PRIVATE-MEMORY-BODY", message: "m" })],
    ["a namespaced body __type", () => cborResponse(404, { __type: "example.memoryservice#SECRET123" })],
    ["a body __type with a suffix", () => cborResponse(404, { __type: "PRIVATE_MEMORY_BODY:http://x" })],
    [
      "the x-amzn-errortype header",
      () => new Response("x", { status: 500, headers: { "x-amzn-errortype": "PRIVATE-MEMORY-BODY" } }),
    ],
    [
      "the header, beside a CBOR body",
      () =>
        new Response(cbor.serialize({ message: "m" }) as Uint8Array<ArrayBuffer>, {
          status: 404,
          headers: { "x-amzn-errortype": "SECRET123" },
        }),
    ],
    ["a non-string __type", () => cborResponse(500, { __type: { secret: "SECRET123" } })],
  ])("does not repeat an unknown error type from %s", async (_label, respond) => {
    for (const call of Object.values(calls)) {
      const error = (await call(failingWith(respond)).catch((e: unknown) => e)) as KiroMemoryError;
      expect(error).toBeInstanceOf(KiroMemoryError);
      expect(error.kind).toBe("unavailable");
      expect(error.errorType).toBeUndefined();
      expectNoSecrets(error, IDENT_SECRETS);
    }
  });

  it.each([
    ["name", () => Object.assign(new Error("x"), { name: "PRIVATE_MEMORY_BODY" })],
    ["code", () => Object.assign(new Error("x"), { code: "SECRET123" })],
    [
      "a nested cause's name and code",
      () =>
        Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("x"), { name: "PRIVATE_MEMORY_BODY", code: "SECRET123" }),
        }),
    ],
    [
      "a deeper cause",
      () =>
        Object.assign(new Error("a"), {
          cause: Object.assign(new Error("b"), { cause: Object.assign(new Error("c"), { code: "SECRET123" }) }),
        }),
    ],
  ])("does not repeat a caught failure's unknown %s", async (_label, failure) => {
    for (const client of [
      createKiroMemoryClient({
        getCredential: () => IDC,
        fetch: (async () => {
          throw failure();
        }) as unknown as typeof fetch,
      }),
      createKiroMemoryClient({ getCredential: () => Promise.reject(failure()) }),
    ]) {
      const error = (await client.get("x").catch((e: unknown) => e)) as KiroMemoryError;
      expect(error).toBeInstanceOf(KiroMemoryError);
      expectNoSecrets(error, IDENT_SECRETS);
    }
  });

  it("bounds a summary to fixed names and codes however long the cause chain", async () => {
    let chain: Error = Object.assign(new Error("root"), { code: "ECONNRESET" });
    for (let i = 0; i < 20; i++) chain = Object.assign(new Error(`level ${i}`), { cause: chain, code: `E${i}SECRET` });
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: (async () => {
        throw chain;
      }) as unknown as typeof fetch,
    });

    const error = (await client.get("x").catch((e: unknown) => e)) as KiroMemoryError;

    expect(error.message).toBe("Kiro memory GetMemory request failed (Error)");
  });

  it("contains a hostile caught value whose getters throw, on every untrusted path", async () => {
    const leak = (text: string) => () => {
      throw new Error(text);
    };
    const hostile = () =>
      new Proxy(
        {},
        {
          get: leak(`getter leak Bearer ${TOKEN} PRIVATE-MEMORY-BODY`),
          getPrototypeOf: leak(`proto leak ${TOKEN}`),
        },
      );
    const throwingGetters = () =>
      Object.defineProperties(new Error("x"), {
        name: { get: leak(`name leak ${TOKEN}`) },
        code: { get: leak(`code leak ${PROFILE_ARN}`) },
        cause: { get: leak("cause leak PRIVATE-MEMORY-BODY") },
      });
    const failingFetch = (value: () => unknown) =>
      (async () => {
        throw value();
      }) as unknown as typeof fetch;
    const resolvingFetch = (value: () => unknown) => (async () => value()) as unknown as typeof fetch;
    const cases: Array<[string, Parameters<typeof createKiroMemoryClient>[0], KiroMemoryError["kind"]]> = [
      ["credential rejects with a proxy", { getCredential: () => Promise.reject(hostile()) }, "unauthorized"],
      [
        "credential rejects with throwing getters",
        { getCredential: () => Promise.reject(throwingGetters()) },
        "unauthorized",
      ],
      ["credential is a proxy", { getCredential: () => hostile() as KiroMemoryCredential }, "unauthorized"],
      [
        "credential field getter throws",
        {
          getCredential: () =>
            Object.defineProperty({ authMethod: "idc" }, "access", {
              get: leak(`access leak ${TOKEN}`),
            }) as KiroMemoryCredential,
        },
        "unauthorized",
      ],
      ["fetch throws a proxy", { getCredential: () => IDC, fetch: failingFetch(hostile) }, "unavailable"],
      [
        "fetch throws throwing getters",
        { getCredential: () => IDC, fetch: failingFetch(throwingGetters) },
        "unavailable",
      ],
      ["fetch resolves a proxy", { getCredential: () => IDC, fetch: resolvingFetch(hostile) }, "unavailable"],
      ["fetch resolves a non-Response", { getCredential: () => IDC, fetch: resolvingFetch(() => ({})) }, "unavailable"],
      [
        "body read rejects with throwing getters",
        {
          getCredential: () => IDC,
          fetch: resolvingFetch(() => {
            const response = new Response(null, { status: 200 });
            response.arrayBuffer = () => Promise.reject(throwingGetters());
            return response;
          }),
        },
        "unavailable",
      ],
      [
        "error headers getter throws",
        {
          getCredential: () => IDC,
          fetch: resolvingFetch(() =>
            Object.defineProperty(new Response("x", { status: 500 }), "headers", { get: leak(`header leak ${TOKEN}`) }),
          ),
        },
        "unavailable",
      ],
    ];
    for (const [label, options, kind] of cases) {
      const client = createKiroMemoryClient(options);
      const error = (await client.put({ content: "PRIVATE-MEMORY-BODY" }).catch((e: unknown) => e)) as KiroMemoryError;
      expect(error, label).toBeInstanceOf(KiroMemoryError);
      expect(error.kind, label).toBe(kind);
      expectNoSecrets(error);
      expect(inspect(error, { depth: 10 }), label).not.toContain("leak");
    }
  });

  it("reports a network failure as unavailable, naming it by type and code only", async () => {
    // undici's shape: a TypeError whose cause is the system error. Both carry planted secrets.
    const cause = Object.assign(new TypeError(`fetch failed ${PROFILE_ARN}`), {
      cause: Object.assign(new Error(`connect ECONNREFUSED Bearer ${TOKEN} PRIVATE-MEMORY-BODY`), {
        code: "ECONNREFUSED",
      }),
    });
    const fetch = vi.fn(async () => {
      throw cause;
    });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.put({ content: "PRIVATE-MEMORY-BODY" }).catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "unavailable", status: undefined });
    expect(error.cause).toBeUndefined();
    expect(error.message).toBe("Kiro memory PutMemory request failed (TypeError, Error, ECONNREFUSED)");
    expectNoSecrets(error);
  });

  it("ignores a cause's name or code that is not a plain identifier", async () => {
    const fetch = vi.fn(async () => {
      throw Object.assign(new Error("x"), { name: `Bearer ${TOKEN}`, code: PROFILE_ARN });
    });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.get("x").catch((e: unknown) => e)) as KiroMemoryError;

    expect(error.message).toBe("Kiro memory GetMemory request failed");
    expectNoSecrets(error);
  });

  it("rejects with the caller's abort reason", async () => {
    const controller = new AbortController();
    const abort = new DOMException("aborted", "AbortError");
    const fetch = vi.fn(async () => {
      controller.abort(abort);
      throw abort;
    });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.get("x", { signal: controller.signal })).rejects.toBe(abort);
  });

  it("fails a change page holding a change it cannot read", async () => {
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        namespace: "KNOWLEDGE",
        to: "v1",
        changes: [{ type: "MERGE", memoryId: "a", changedAt: 1 }],
      }),
    );
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.listChanges()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("fails a success answer that is not CBOR", async () => {
    const fetch = vi.fn(async () => new Response("<html>login</html>", { status: 200 }));
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    await expect(client.get("x")).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("Kiro memory client: responses that do not match the service model", () => {
  const validMemory = {
    memoryId: "x",
    namespace: "KNOWLEDGE",
    content: "body",
    status: "active",
    createdAt: 1,
    updatedAt: 2,
  };
  const validChange = {
    type: "ADD",
    memoryId: "a",
    changedAt: 1,
    memory: { memoryId: "a", updatedAt: 1, content: "A" },
  };
  const validPage = { namespace: "KNOWLEDGE", to: "v1", changes: [validChange] };

  function answering(...bodies: unknown[]) {
    let index = 0;
    const fetch = vi.fn(async () => cborResponse(200, bodies[Math.min(index++, bodies.length - 1)]));
    return createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });
  }

  function without(value: Record<string, unknown>, key: string): Record<string, unknown> {
    const { [key]: _dropped, ...rest } = value;
    return rest;
  }

  it("accepts the well-formed baselines these cases break", async () => {
    await expect(answering({ memory: validMemory }).get("x")).resolves.toMatchObject({ status: "active" });
    await expect(answering(validPage).listChanges()).resolves.toMatchObject({ to: "v1" });
    await expect(answering({ memoryId: "x" }).put({ content: "c" })).resolves.toEqual({ memoryId: "x" });
  });

  it.each([
    "memoryId",
    "namespace",
    "content",
    "status",
    "createdAt",
    "updatedAt",
  ])("fails GetMemory when the memory lacks required %s", async (field) => {
    const error = (await answering({ memory: without(validMemory, field) })
      .get("x")
      .catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toMatchObject({ kind: "unavailable", operation: "GetMemory" });
    expect(error.message).toContain(field);
  });

  it.each([
    ["an unknown status", { status: "archived" }],
    ["a status in the wrong case", { status: "ACTIVE" }],
    ["a non-integer timestamp", { createdAt: "yesterday" }],
    ["scopes holding a non-string", { scopes: ["ok", 1] }],
    ["metadata holding a non-string", { metadata: { k: 1 } }],
    ["a title that is not a string", { title: 7 }],
    ["an id outside the model's characters", { memoryId: "x/../y" }],
  ])("fails GetMemory on %s rather than coercing it", async (_label, override) => {
    await expect(answering({ memory: { ...validMemory, ...override } }).get("x")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("fails GetMemory when the answer has no memory at all", async () => {
    await expect(answering({}).get("x")).rejects.toMatchObject({ kind: "unavailable" });
  });

  // In the model an optional member is omitted, never null. A null is a shape this client does not know.
  const optionalMemoryMembers = ["title", "summary", "memoryType", "sessionId", "scopes", "topic", "metadata"];
  const optionalEntryMembers = ["title", "summary", "memoryType", "content", "scopes", "topic", "metadata"];

  it.each(
    optionalMemoryMembers,
  )("fails GetMemory whose memory sends %s as null rather than omitting it", async (field) => {
    const error = (await answering({ memory: { ...validMemory, [field]: null } })
      .get("x")
      .catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toMatchObject({ kind: "unavailable", operation: "GetMemory" });
    expect(error.message).toContain(field);
  });

  it.each(
    optionalEntryMembers,
  )("fails a change whose memory sends %s as null rather than omitting it", async (field) => {
    const change = { ...validChange, memory: { ...validChange.memory, [field]: null } };
    const error = (await answering({ ...validPage, changes: [change] })
      .listChanges()
      .catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toMatchObject({ kind: "unavailable", operation: "ListMemoryChanges" });
    expect(error.message).toContain(field);
  });

  it.each([
    ["from", { ...validPage, from: null }],
    ["nextToken", { ...validPage, nextToken: null }],
  ])("fails a change page that sends %s as null rather than omitting it", async (field, page) => {
    const error = (await answering(page)
      .listChanges()
      .catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toMatchObject({ kind: "unavailable" });
    expect(error.message).toContain(field);
  });

  it("fails an ADD whose memory is null, and a REMOVE that carries a memory member", async () => {
    await expect(
      answering({ ...validPage, changes: [{ ...validChange, memory: null }] }).listChanges(),
    ).rejects.toMatchObject({ kind: "unavailable" });
    for (const memory of [null, validChange.memory]) {
      await expect(
        answering({
          ...validPage,
          from: "v0",
          changes: [{ type: "REMOVE", memoryId: "a", changedAt: 3, memory }],
        }).listChanges({ from: "v0" }),
      ).rejects.toMatchObject({ kind: "unavailable" });
    }
  });

  it("fails a timestamp a number cannot hold exactly", async () => {
    await expect(answering({ memory: { ...validMemory, updatedAt: 2n ** 64n } }).get("x")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("still accepts every optional member when it is present and well-typed", async () => {
    const full = {
      ...validMemory,
      title: "t",
      summary: "s",
      memoryType: "SEMANTIC",
      sessionId: "sid",
      scopes: ["Global"],
      topic: "tp",
      metadata: { k: "v" },
    };
    await expect(answering({ memory: full }).get("x")).resolves.toMatchObject({ title: "t", metadata: { k: "v" } });
  });

  it("fails GetMemory when the answer is for a different memory or namespace", async () => {
    await expect(answering({ memory: { ...validMemory, memoryId: "y" } }).get("x")).rejects.toMatchObject({
      kind: "unavailable",
    });
    await expect(answering({ memory: { ...validMemory, namespace: "OTHER" } }).get("x")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("fails PutMemory when the answer lacks the required memory id", async () => {
    await expect(answering({}).put({ content: "c" })).rejects.toMatchObject({
      kind: "unavailable",
      operation: "PutMemory",
    });
  });

  it("fails PutMemory when the answer names a different memory than the id sent", async () => {
    await expect(answering({ memoryId: "other" }).put({ content: "c", memoryId: "mine" })).rejects.toMatchObject({
      kind: "unavailable",
    });
    await expect(answering({ memoryId: "mine" }).put({ content: "c", memoryId: "mine" })).resolves.toEqual({
      memoryId: "mine",
    });
  });

  it.each(["namespace", "to", "changes"])("fails a change page lacking required %s", async (field) => {
    const error = (await answering(without(validPage, field))
      .listChanges()
      .catch((e: unknown) => e)) as KiroMemoryError;
    expect(error).toMatchObject({ kind: "unavailable", operation: "ListMemoryChanges" });
    expect(error.message).toContain(field);
  });

  it("fails a change page for a namespace other than the one requested", async () => {
    await expect(answering({ ...validPage, namespace: "OTHER" }).listChanges()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("fails a change page whose nextToken is empty instead of reading it as the last page", async () => {
    await expect(answering({ ...validPage, nextToken: "" }).listChanges()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it.each(["type", "memoryId", "changedAt"])("fails a change page whose change lacks required %s", async (field) => {
    await expect(
      answering({ ...validPage, changes: [without(validChange, field)] }).listChanges(),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it.each(["ADD", "UPDATE"])("fails a %s change that carries no memory", async (type) => {
    await expect(
      answering({ ...validPage, changes: [{ type, memoryId: "a", changedAt: 1 }] }).listChanges(),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it.each(["memoryId", "updatedAt"])("fails a change whose memory lacks required %s", async (field) => {
    const change = { ...validChange, memory: without(validChange.memory, field) };
    await expect(answering({ ...validPage, changes: [change] }).listChanges()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("fails a change whose memory names a different id than the change", async () => {
    const change = { ...validChange, memory: { ...validChange.memory, memoryId: "b" } };
    await expect(answering({ ...validPage, changes: [change] }).listChanges()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("accepts a REMOVE change without a memory on an incremental listing", async () => {
    const page = await answering({
      ...validPage,
      from: "v0",
      changes: [{ type: "REMOVE", memoryId: "a", changedAt: 3 }],
    }).listChanges({ from: "v0" });
    expect(page.changes).toEqual([{ type: "REMOVE", memoryId: "a", changedAt: 3 }]);
  });

  it("refuses an incremental answer to a full listing instead of folding it as every memory", async () => {
    // The reviewer's reproducer: listAll omits `from`, the answer carries one.
    const client = answering({ ...validPage, from: "v-old", to: "v-new" });

    const error = (await client.listAll().catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "unavailable", operation: "ListMemoryChanges" });
    expect(error.message).toContain("from present on a full sync");
    await expect(client.listChanges()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("reads an empty `from` as the full-sync marker", async () => {
    await expect(answering({ ...validPage, from: "" }).listAll()).resolves.toMatchObject({ version: "v1" });
  });

  it("refuses an answer whose `from` differs from the one sent", async () => {
    await expect(answering({ ...validPage, from: "v-other" }).listChanges({ from: "v0" })).rejects.toMatchObject({
      kind: "unavailable",
    });
    // Omitting the echo on an incremental listing would read it as a full sync.
    await expect(answering(validPage).listChanges({ from: "v0" })).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses an answer for a different concrete `to`, but accepts any version for `latest`", async () => {
    await expect(answering({ ...validPage, to: "v2" }).listChanges({ to: "v1" })).rejects.toMatchObject({
      kind: "unavailable",
    });
    await expect(answering({ ...validPage, to: "v1" }).listChanges({ to: "v1" })).resolves.toMatchObject({ to: "v1" });
    await expect(answering({ ...validPage, to: "v7" }).listChanges({ to: "latest" })).resolves.toMatchObject({
      to: "v7",
    });
  });

  it.each(["UPDATE", "REMOVE"])("refuses a full-sync page holding a %s", async (type) => {
    const change = type === "REMOVE" ? { type, memoryId: "a", changedAt: 1 } : { ...validChange, type };
    await expect(answering({ ...validPage, changes: [change] }).listChanges()).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("refuses an oversized version token", async () => {
    const long = "v".repeat(KIRO_MEMORY_LIMITS.versionTokenMaxLength + 1);
    await expect(answering({ ...validPage, to: long }).listChanges()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("stops listAll when the service repeats a pagination token instead of paging forever", async () => {
    const fetch = vi.fn(async () => cborResponse(200, { ...validPage, nextToken: "same" }));
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = (await client.listAll().catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "unavailable" });
    expect(error.message).toContain("pagination token it already returned");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("returns no version from listAll when a later page is malformed", async () => {
    // The first page is valid and points at a second; the second holds an ADD without its memory.
    // Returning a version here would let a caller sync from v1 and never see memory b.
    const client = answering(
      { ...validPage, nextToken: "p2" },
      { ...validPage, changes: [{ type: "ADD", memoryId: "b", changedAt: 2 }] },
    );

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("fails listAll when its pages disagree on the listing's version", async () => {
    const client = answering({ ...validPage, nextToken: "p2" }, { ...validPage, to: "v2" });

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable" });
  });
});

describe("Kiro memory client: local validation", () => {
  const client = () => {
    const fetch = vi.fn();
    return {
      fetch,
      client: createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch }),
    };
  };

  it.each([
    ["empty content", { content: "" }, "content is required"],
    ["oversized content", { content: "x".repeat(KIRO_MEMORY_LIMITS.contentMaxLength + 1) }, "content exceeds"],
    ["id with a slash", { content: "c", memoryId: "../etc" }, "memoryId may contain only"],
    ["id with a trailing newline", { content: "c", memoryId: "abc\n" }, "memoryId may contain only"],
    ["unknown memory type", { content: "c", memoryType: "EPISODIC" }, "memoryType must be one of"],
    ["too many scopes", { content: "c", scopes: Array.from({ length: 51 }, () => "s") }, "scopes holds more than"],
    ["non-string metadata", { content: "c", metadata: { k: 1 } }, "metadata values must be strings"],
    ["bad namespace", { content: "c", namespace: "bad ns" }, "namespace may contain only"],
  ])("rejects %s before sending", async (_label, input, detail) => {
    const { fetch, client: memory } = client();

    const error = (await memory.put(input as never).catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toMatchObject({ kind: "invalid", operation: "PutMemory", status: undefined });
    expect(error.message).toContain(detail);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range page size before sending", async () => {
    const { fetch, client: memory } = client();

    for (const maxResults of [99, 1001, 0, 100.5]) {
      const error = (await memory.listChanges({ maxResults }).catch((e: unknown) => e)) as KiroMemoryError;
      expect(error).toMatchObject({ kind: "invalid", operation: "ListMemoryChanges" });
      expect(error.message).toContain("from 100 to 1000");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an empty or oversized pagination token before sending", async () => {
    const { fetch, client: memory } = client();
    const limit = KIRO_MEMORY_LIMITS.paginationTokenMaxLength;

    expect(limit).toBe(4096);
    await expect(memory.listChanges({ nextToken: "" })).rejects.toMatchObject({ kind: "invalid" });
    await expect(memory.listChanges({ nextToken: "t".repeat(limit + 1) })).rejects.toMatchObject({
      kind: "invalid",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends page sizes and pagination tokens at the model's bounds", async () => {
    const bff = fakeBff();
    const memory = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });
    await memory.put({ content: "c", memoryId: "a" });

    await memory.listChanges({ maxResults: KIRO_MEMORY_LIMITS.minResultsPerChangePage });
    await memory.listChanges({ maxResults: KIRO_MEMORY_LIMITS.maxResultsPerChangePage });
    await memory.listChanges({ nextToken: "0".repeat(KIRO_MEMORY_LIMITS.paginationTokenMaxLength) });

    expect(bff.captured.slice(1).map((request) => request.body.maxResults)).toEqual([100, 1000, undefined]);
    expect(String(bff.captured[3].body.nextToken)).toHaveLength(4096);
  });

  it("rejects an invalid memory id on get and delete before sending", async () => {
    const { fetch, client: memory } = client();

    await expect(memory.get("a b")).rejects.toMatchObject({ kind: "invalid", operation: "GetMemory" });
    await expect(memory.delete("")).rejects.toMatchObject({ kind: "invalid", operation: "DeleteMemory" });
    expect(fetch).not.toHaveBeenCalled();
  });

  // Values a JavaScript caller can pass that the TypeScript types forbid. Each must fail locally as
  // `invalid`, before any credential is read or request sent.
  const runtime: Array<[string, (memory: ReturnType<typeof createKiroMemoryClient>) => Promise<unknown>, string]> = [
    [
      "a scope that is undefined",
      (m) => m.put({ content: "c", scopes: [undefined as never] }),
      "scope must be a string",
    ],
    ["a scope that is a number", (m) => m.put({ content: "c", scopes: ["ok", 7 as never] }), "scope must be a string"],
    ["a scope that is null", (m) => m.put({ content: "c", scopes: [null as never] }), "scope must be a string"],
    [
      "scopes that are not an array",
      (m) => m.put({ content: "c", scopes: "Global" as never }),
      "scopes must be an array",
    ],
    ["a null title", (m) => m.put({ content: "c", title: null as never }), "title must be a string"],
    ["a numeric memoryId", (m) => m.put({ content: "c", memoryId: 5 as never }), "memoryId is required"],
    ["metadata that is an array", (m) => m.put({ content: "c", metadata: [] as never }), "metadata must be an object"],
    [
      "metadata that is a Map",
      (m) => m.put({ content: "c", metadata: new Map() as never }),
      "metadata must be an object",
    ],
    ["a null put input", (m) => m.put(null as never), "input must be an object"],
    ["a string put input", (m) => m.put("content" as never), "input must be an object"],
    ["a null namespace", (m) => m.put({ content: "c", namespace: null as never }), "namespace is required"],
    ["a non-signal put signal", (m) => m.put({ content: "c" }, {} as never), "signal must be an AbortSignal"],
    ["a numeric get id", (m) => m.get(7 as never), "memoryId is required"],
    ["null get options", (m) => m.get("x", null as never), "options must be an object"],
    ["a numeric get namespace", (m) => m.get("x", { namespace: 7 as never }), "namespace is required"],
    ["a non-signal get signal", (m) => m.get("x", { signal: "stop" as never }), "signal must be an AbortSignal"],
    ["a numeric retiredReason", (m) => m.delete("x", { retiredReason: 7 as never }), "retiredReason must be a string"],
    ["an empty retiredReason", (m) => m.delete("x", { retiredReason: "" }), "retiredReason must be a string"],
    [
      "an oversized retiredReason",
      (m) => m.delete("x", { retiredReason: "r".repeat(KIRO_MEMORY_LIMITS.retiredReasonMaxLength + 1) }),
      "retiredReason must be a string",
    ],
    ["null delete options", (m) => m.delete("x", null as never), "options must be an object"],
    ["null listChanges input", (m) => m.listChanges(null as never), "input must be an object"],
    ["a numeric from", (m) => m.listChanges({ from: 7 as never }), "from must be a string"],
    ["a null nextToken", (m) => m.listChanges({ nextToken: null as never }), "nextToken must be a string"],
    ["a string maxResults", (m) => m.listChanges({ maxResults: "500" as never }), "maxResults must be an integer"],
    ["a non-signal listChanges signal", (m) => m.listChanges({}, 1 as never), "signal must be an AbortSignal"],
    ["null listAll options", (m) => m.listAll(null as never), "options must be an object"],
    ["a non-signal listAll signal", (m) => m.listAll({ signal: {} as never }), "signal must be an AbortSignal"],
  ];

  it.each(runtime)("rejects %s locally without reading a credential or sending", async (_label, call, detail) => {
    const fetch = vi.fn();
    const getCredential = vi.fn(() => IDC);
    const memory = createKiroMemoryClient({ getCredential, fetch: fetch as typeof globalThis.fetch });

    const error = (await call(memory).catch((e: unknown) => e)) as KiroMemoryError;

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ kind: "invalid", status: undefined });
    expect(error.message).toContain(detail);
    expect(getCredential).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("still sends a string retiredReason", async () => {
    const bff = fakeBff();
    const memory = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });

    await memory.delete("x", { retiredReason: "superseded" });

    expect(bff.captured[0].body.retiredReason).toBe("superseded");
  });

  it("refuses options without a getCredential function", () => {
    expect(() => createKiroMemoryClient(undefined as never)).toThrow(KiroMemoryError);
    expect(() => createKiroMemoryClient({ getCredential: "token" } as never)).toThrow(KiroMemoryError);
  });

  it.each([
    ["a numeric endpoint", { endpoint: 443 }, "endpoint must be a string"],
    ["an object endpoint", { endpoint: new URL("https://app.kiro.dev") }, "endpoint must be a string"],
    ["a non-function fetch", { fetch: "https://app.kiro.dev" }, "fetch must be a function"],
    ["a numeric namespace", { namespace: 7 }, "namespace is required"],
    ["a null namespace", { namespace: null }, "namespace is required"],
    ["a namespace outside the model's characters", { namespace: "a/b" }, "namespace may contain only"],
    ["null options", null, "options must be an object"],
    ["array options", [], "options must be an object"],
  ])("refuses construction with %s as invalid, not a raw error", (_label, extra, detail) => {
    const getCredential = vi.fn(() => IDC);
    const options = extra === null || Array.isArray(extra) ? extra : { getCredential, ...extra };

    let error: unknown;
    try {
      createKiroMemoryClient(options as never);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect(error).toMatchObject({ kind: "invalid", status: undefined });
    expect((error as Error).message).toContain(detail);
    expect(getCredential).not.toHaveBeenCalled();
  });

  it("resolveKiroMemoryEndpoint refuses a non-string as invalid", () => {
    expect(() => resolveKiroMemoryEndpoint(443 as never)).toThrow(KiroMemoryError);
  });

  it("reads construction options once, so a later change to them has no effect", async () => {
    const bff = fakeBff();
    const options = { getCredential: () => IDC, fetch: bff.fetch as typeof fetch, namespace: "first" };
    const memory = createKiroMemoryClient(options);
    options.namespace = "second";

    await memory.put({ content: "c" });

    expect(bff.captured[0].body.namespace).toBe("first");
  });
});

describe("Kiro memory client: hostile caller values", () => {
  const SECRET = "PRIVATE-MEMORY-BODY";
  const leak = () => {
    throw new Error(`hostile leak ${SECRET} Bearer ${TOKEN}`);
  };
  /** A proxy every trap of which throws. */
  const proxy = () =>
    new Proxy({}, { get: leak, getPrototypeOf: leak, has: leak, ownKeys: leak, getOwnPropertyDescriptor: leak });
  /** A plain object whose one member is a throwing getter. */
  const getter = (key: string, base: Record<string, unknown> = {}) =>
    Object.defineProperty({ ...base }, key, { get: leak, enumerable: true });
  const throwingArray = () => {
    const list = ["ok"];
    Object.defineProperty(list, 0, { get: leak });
    return list;
  };

  function expectContained(error: unknown, label: string): void {
    expect(error, label).toBeInstanceOf(KiroMemoryError);
    expect((error as KiroMemoryError).kind, label).toBe("invalid");
    expect((error as KiroMemoryError).status, label).toBeUndefined();
    expectNoSecrets(error);
    expect(inspect(error, { depth: 10 }), label).not.toContain("hostile leak");
  }

  const methodCases: Array<[string, (m: ReturnType<typeof createKiroMemoryClient>) => Promise<unknown>]> = [
    ["put input proxy", (m) => m.put(proxy() as never)],
    ["put content getter", (m) => m.put(getter("content") as never)],
    ["put title getter", (m) => m.put(getter("title", { content: "c" }) as never)],
    ["put namespace getter", (m) => m.put(getter("namespace", { content: "c" }) as never)],
    ["put scopes proxy", (m) => m.put({ content: "c", scopes: proxy() as never })],
    ["put scope entry getter", (m) => m.put({ content: "c", scopes: throwingArray() })],
    ["put metadata proxy", (m) => m.put({ content: "c", metadata: proxy() as never })],
    ["put metadata value getter", (m) => m.put({ content: "c", metadata: getter("k") as never })],
    ["put signal proxy", (m) => m.put({ content: "c" }, proxy() as never)],
    ["get options proxy", (m) => m.get("x", proxy() as never)],
    ["get namespace getter", (m) => m.get("x", getter("namespace") as never)],
    ["get signal getter", (m) => m.get("x", getter("signal") as never)],
    ["delete options proxy", (m) => m.delete("x", proxy() as never)],
    ["delete retiredReason getter", (m) => m.delete("x", getter("retiredReason") as never)],
    ["listChanges input proxy", (m) => m.listChanges(proxy() as never)],
    ["listChanges from getter", (m) => m.listChanges(getter("from") as never)],
    ["listChanges maxResults getter", (m) => m.listChanges(getter("maxResults") as never)],
    ["listAll options proxy", (m) => m.listAll(proxy() as never)],
    ["listAll namespace getter", (m) => m.listAll(getter("namespace") as never)],
  ];

  it.each(methodCases)("contains a %s as invalid, reading no credential and sending nothing", async (label, call) => {
    const fetch = vi.fn();
    const getCredential = vi.fn(() => IDC);
    const memory = createKiroMemoryClient({ getCredential, fetch: fetch as typeof globalThis.fetch });

    const error = await call(memory).catch((e: unknown) => e);

    expectContained(error, label);
    expect(getCredential, label).not.toHaveBeenCalled();
    expect(fetch, label).not.toHaveBeenCalled();
  });

  it.each([
    ["an options proxy", () => proxy()],
    ["a throwing getCredential getter", () => getter("getCredential")],
    ["a throwing endpoint getter", () => getter("endpoint", { getCredential: () => IDC })],
    ["a throwing fetch getter", () => getter("fetch", { getCredential: () => IDC })],
    ["a throwing namespace getter", () => getter("namespace", { getCredential: () => IDC })],
  ])("contains %s at construction as invalid", (label, options) => {
    let error: unknown;
    try {
      createKiroMemoryClient(options() as never);
    } catch (e) {
      error = e;
    }
    expectContained(error, label);
  });

  it("sends the values it validated, not ones a getter returns on a second read", async () => {
    const bff = fakeBff();
    const memory = createKiroMemoryClient({ getCredential: () => IDC, fetch: bff.fetch as typeof fetch });
    let reads = 0;
    const input = Object.defineProperty({}, "content", {
      enumerable: true,
      get: () => (reads++ === 0 ? "checked" : "x".repeat(KIRO_MEMORY_LIMITS.contentMaxLength + 10)),
    });

    await memory.put(input as never);

    expect(reads).toBe(1);
    expect(bff.captured[0].body.content).toBe("checked");
  });

  it("kiroMemoryIdpHeader contains a hostile credential", () => {
    expect(kiroMemoryIdpHeader(proxy() as never)).toBeUndefined();
    expect(kiroMemoryIdpHeader(getter("authMethod", { access: "t" }) as never)).toBeUndefined();
    expect(kiroMemoryIdpHeader(null as never)).toBeUndefined();
  });
});

describe("Kiro memory endpoint", () => {
  it("defaults to production", () => {
    expect(resolveKiroMemoryEndpoint()).toBe("https://app.kiro.dev");
  });

  it.each(["https://app.kiro.dev/", "http://localhost:8080", "http://127.0.0.1:9000"])("accepts %s", (url) => {
    expect(() => resolveKiroMemoryEndpoint(url)).not.toThrow();
  });

  it.each([
    "http://app.kiro.dev",
    "https://other.app.kiro.dev",
    "https://evil.example",
    "https://app.kiro.dev.evil.example",
    "http://localhost.evil.com",
    "not a url",
  ])("refuses %s", (url) => {
    expect(() => resolveKiroMemoryEndpoint(url)).toThrow(KiroMemoryError);
  });

  it("reads the override from KIRO_MEMORY_ENDPOINT and names only scheme and host when refusing it", () => {
    process.env.KIRO_MEMORY_ENDPOINT = "https://user:pass@evil.example/path?sig=secret";

    const error = (() => {
      try {
        resolveKiroMemoryEndpoint();
      } catch (e) {
        return e as Error;
      }
    })();

    expect(error?.message).toContain("https://evil.example");
    expect(error?.message).not.toContain("pass");
    expect(error?.message).not.toContain("secret");
  });

  it("sends requests to the overridden endpoint", async () => {
    const bff = fakeBff();
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      endpoint: "http://localhost:8080",
      fetch: bff.fetch as typeof fetch,
    });

    await client.put({ content: "c" });

    expect(bff.captured[0].url).toBe("http://localhost:8080/service/KiroWebBearerService/operation/PutMemory");
  });
});
