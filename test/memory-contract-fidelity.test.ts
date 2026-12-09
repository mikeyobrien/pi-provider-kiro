import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { cbor } from "@smithy/core/cbor";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKiroMemoryClient,
  KIRO_MEMORY_LIMITS,
  type KiroMemoryClient,
  type KiroMemoryCredential,
  KiroMemoryError,
  type KiroPutMemoryInput,
  kiroMemoryIdpHeader,
} from "../src/memory.js";

// Made-up namespaces: the client must match whatever its model names, not any one service's spelling.
vi.mock("../src/memory-model.js", () => ({
  MEMORY_SERVICE_NAMESPACE: "example.memoryservice",
  MEMORY_VALIDATION_NAMESPACE: "example.validation",
}));

import { loadKiroMemoryToolsConfig, registerKiroMemoryTools } from "../src/memory-tools.js";

// Contract tests for what the client takes from outside its own code: only the caller's OWN fields
// (never Object.prototype or a custom prototype), the caller's abort at every await, CBOR text exactly
// as sent (a leading U+FEFF included), and response members only within the service model's bounds.

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST";
const TOKEN = "test-access-token-SECRET";
const IDC: KiroMemoryCredential = { access: TOKEN, profileArn: PROFILE_ARN, authMethod: "idc" };
const MARKED = { "smithy-protocol": "rpc-v2-cbor", "content-type": "application/cbor" };

function cborResponse(status: number, body: unknown): Response {
  return new Response(cbor.serialize(body) as Uint8Array<ArrayBuffer>, { status, headers: MARKED });
}

function settle<T>(promise: Promise<T>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

function sentBody(fetch: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  return cbor.deserialize(fetch.mock.calls[call]?.[1]?.body as Uint8Array) as Record<string, unknown>;
}

/** Set members on Object.prototype for the duration of `run`, then remove them whatever happens. */
async function withPollutedPrototype(members: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  for (const [key, value] of Object.entries(members)) {
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
  }
  try {
    await run();
  } finally {
    for (const key of Object.keys(members)) delete (Object.prototype as Record<string, unknown>)[key];
  }
}

const MEMORY = {
  memoryId: "m",
  namespace: "KNOWLEDGE",
  content: "c",
  status: "active",
  createdAt: 1,
  updatedAt: 2,
};

describe("Kiro memory client: only the caller's own fields are read", () => {
  it("never takes an identity provider or namespace from a polluted Object.prototype", async () => {
    await withPollutedPrototype(
      { socialProvider: "google", namespace: "POLLUTED", profileArn: "arn:polluted", endpoint: "http://localhost:1" },
      async () => {
        // A desktop credential naming no provider of its own: the polluted `google` must not name one.
        const desktopFetch = vi.fn(async () => cborResponse(200, { memoryId: "m" }));
        const desktop = createKiroMemoryClient({
          getCredential: () => ({ access: TOKEN, authMethod: "desktop" }),
          fetch: desktopFetch as unknown as typeof globalThis.fetch,
        });
        const refused = (await settle(desktop.put({ content: "c" }))) as KiroMemoryError;
        expect(refused).toBeInstanceOf(KiroMemoryError);
        expect(refused.kind).toBe("unauthorized");
        expect(desktopFetch).not.toHaveBeenCalled();
        expect(kiroMemoryIdpHeader({ access: TOKEN, authMethod: "desktop" })).toBeUndefined();

        // An IdC credential with no profile of its own must not borrow the polluted one.
        expect(kiroMemoryIdpHeader({ access: TOKEN, authMethod: "idc" })).toBeUndefined();

        // Every per-call bag (and none at all) keeps the client's namespace and endpoint.
        const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
          const op = url.split("/").pop();
          if (op === "PutMemory") return cborResponse(200, { memoryId: "m" });
          if (op === "GetMemory") return cborResponse(200, { memory: MEMORY });
          if (op === "DeleteMemory") return cborResponse(200, {});
          return cborResponse(200, { namespace: "KNOWLEDGE", to: "v1", changes: [] });
        });
        const client = createKiroMemoryClient({
          getCredential: () => IDC,
          fetch: fetch as unknown as typeof globalThis.fetch,
        });
        expect(client.endpoint).toBe("https://app.kiro.dev");
        expect(client.namespace).toBe("KNOWLEDGE");
        await client.put({ content: "c" });
        await client.get("m");
        await client.get("m", {});
        await client.delete("m");
        await client.listChanges();
        await client.listChanges({});
        await client.listAll();
        expect(fetch.mock.calls.length).toBe(7);
        for (let call = 0; call < fetch.mock.calls.length; call++) {
          expect(String(fetch.mock.calls[call]?.[0])).toMatch(/^https:\/\/app\.kiro\.dev\//);
          expect(sentBody(fetch, call).namespace).toBe("KNOWLEDGE");
          const headers = fetch.mock.calls[call]?.[1]?.headers as Record<string, string>;
          expect(headers["X-Kiro-Idp"]).toBe("AWSIdC");
          expect(headers["X-Kiro-Profile-Arn"]).toBe(PROFILE_ARN);
        }
      },
    );
  });

  it("never takes an abort signal, page size or cursor from a polluted Object.prototype", async () => {
    const aborted = AbortSignal.abort("polluted");
    await withPollutedPrototype({ signal: aborted, maxResults: 7, from: "v0", nextToken: "t" }, async () => {
      const fetch = vi.fn(async () => cborResponse(200, { namespace: "KNOWLEDGE", to: "v1", changes: [] }));
      const client = createKiroMemoryClient({
        getCredential: () => IDC,
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
      await expect(client.listChanges({})).resolves.toMatchObject({ to: "v1" });
      await expect(client.listAll({})).resolves.toMatchObject({ version: "v1" });
      expect(sentBody(fetch)).toEqual({ namespace: "KNOWLEDGE" });
    });
  });

  it.each([
    ["a credential whose identity lives on a custom prototype", Object.create({ ...IDC })],
    [
      "a credential whose access token is inherited",
      Object.assign(Object.create({ access: TOKEN }), { authMethod: "idc", profileArn: PROFILE_ARN }),
    ],
    [
      "a credential whose profile ARN is inherited",
      Object.assign(Object.create({ profileArn: PROFILE_ARN }), { access: TOKEN, authMethod: "idc" }),
    ],
    ["a blank access token", { ...IDC, access: " " }],
    ["a whitespace-padded access token", { ...IDC, access: ` ${TOKEN}` }],
    ["an access token holding a line break", { ...IDC, access: `${TOKEN}\r\nX-Injected: 1` }],
    ["a blank profile ARN on IdC", { ...IDC, profileArn: " " }],
    ["a profile ARN holding a line break", { ...IDC, profileArn: `${PROFILE_ARN}\n` }],
    ["a non-ASCII profile ARN", { ...IDC, profileArn: `${PROFILE_ARN}é` }],
  ])("refuses %s locally, sending nothing", async (label, credential) => {
    const fetch = vi.fn(async () => cborResponse(200, { memoryId: "m" }));
    const client = createKiroMemoryClient({
      getCredential: () => credential as KiroMemoryCredential,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const error = (await settle(client.put({ content: "c" }))) as KiroMemoryError;

    expect(error, label).toBeInstanceOf(KiroMemoryError);
    expect(error.kind, label).toBe("unauthorized");
    expect(fetch, label).not.toHaveBeenCalled();
    expect(error.message, label).not.toContain(TOKEN);
    expect(kiroMemoryIdpHeader(credential as KiroMemoryCredential), label).toBeUndefined();
  });

  it("treats a blank start URL as none", () => {
    // A blank start URL names no Builder ID; with a profile the sign-in is an organization's IdC.
    expect(kiroMemoryIdpHeader({ ...IDC, startUrl: " " })).toBe("AWSIdC");
  });

  it("reads a blank access token as no credential, not as a malformed one", async () => {
    const client = createKiroMemoryClient({ getCredential: () => ({ ...IDC, access: "  " }), fetch: vi.fn() });
    await expect(client.put({ content: "c" })).rejects.toMatchObject({
      kind: "unauthorized",
      message: "Kiro memory PutMemory has no Kiro credential; log in first",
    });
  });

  it("reads a blank profile ARN as none: Builder ID by start URL is sent without one", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => cborResponse(200, { memoryId: "m" }));
    const client = createKiroMemoryClient({
      getCredential: () => ({
        access: TOKEN,
        authMethod: "idc",
        profileArn: " ",
        startUrl: "https://view.awsapps.com/start",
      }),
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await client.put({ content: "c" });
    const headers = fetch.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers["X-Kiro-Idp"]).toBe("BuilderId");
    expect(headers).not.toHaveProperty("X-Kiro-Profile-Arn");
  });

  it("refuses constructor options whose members are inherited", () => {
    const inherited = Object.create({ getCredential: () => IDC, fetch: vi.fn() });
    expect(() => createKiroMemoryClient(inherited)).toThrow(/getCredential must be a function/);
  });

  it("refuses a per-call input whose members come from a custom prototype", async () => {
    const fetch = vi.fn(async () => cborResponse(200, { memoryId: "m" }));
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    // Not a plain object: the class-instance check already refuses it, and own-only reads back that up.
    const error = (await settle(client.put(Object.create({ content: "c" })))) as KiroMemoryError;
    expect(error.kind).toBe("invalid");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not let a polluted Object.prototype enable the memory tools or pick their namespace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kiro-memory-settings-"));
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-provider-kiro": { memory: {} } }));
      await withPollutedPrototype({ enabled: true, namespace: "POLLUTED" }, async () => {
        expect(loadKiroMemoryToolsConfig(dir)).toEqual({ enabled: false });
      });
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ "pi-provider-kiro": { memory: { enabled: true } } }));
      await withPollutedPrototype({ namespace: "POLLUTED", endpoint: "http://localhost:1" }, async () => {
        expect(loadKiroMemoryToolsConfig(dir)).toEqual({ enabled: true });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Kiro memory client: an aborted call rejects with its reason at every await", () => {
  const OK: Record<string, () => unknown> = {
    PutMemory: () => ({ memoryId: "m" }),
    GetMemory: () => ({ memory: MEMORY }),
    DeleteMemory: () => ({}),
    ListMemoryChanges: () => ({ namespace: "KNOWLEDGE", to: "v1", changes: [] }),
  };

  type Run = (client: KiroMemoryClient, signal: AbortSignal) => Promise<unknown>;
  const calls: Array<[string, Run]> = [
    ["put", (client, signal) => client.put({ content: "c" }, signal)],
    ["get", (client, signal) => client.get("m", { signal })],
    ["delete", (client, signal) => client.delete("m", { signal })],
    ["listChanges", (client, signal) => client.listChanges({}, signal)],
    ["listAll", (client, signal) => client.listAll({ signal })],
  ];

  function okFetch() {
    return vi.fn(async (url: string) => cborResponse(200, OK[String(url.split("/").pop())]?.()));
  }

  it.each(
    calls,
  )("%s: a signal aborted before the call resolves no credential and sends nothing", async (_name, run) => {
    const reason = new Error("caller gave up");
    const getCredential = vi.fn(() => IDC);
    const fetch = okFetch();
    const client = createKiroMemoryClient({ getCredential, fetch: fetch as unknown as typeof globalThis.fetch });

    await expect(run(client, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(getCredential).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(calls)("%s: an abort while the credential is pending sends nothing", async (_name, run) => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = okFetch();
    const client = createKiroMemoryClient({
      getCredential: async () => {
        controller.abort(reason);
        return IDC;
      },
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(calls)("%s: a credential failure racing the abort rejects with the abort", async (_name, run) => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = okFetch();
    const client = createKiroMemoryClient({
      getCredential: async () => {
        controller.abort(reason);
        throw new Error(`refresh failed for ${TOKEN}`);
      },
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(
    calls,
  )("%s: a fetch that ignores the signal and succeeds still rejects with the abort", async (_name, run) => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) => {
      controller.abort(reason);
      return cborResponse(200, OK[String(url.split("/").pop())]?.());
    });
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(
    calls,
  )("%s: a body reader that ignores the signal and succeeds still rejects with the abort", async (_name, run) => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) => {
      const bytes = cbor.serialize(OK[String(url.split("/").pop())]?.()) as Uint8Array;
      return {
        status: 200,
        headers: new Headers(MARKED),
        arrayBuffer: async () => {
          controller.abort(reason);
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
      } as unknown as Response;
    });
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
  });

  it.each(calls)("%s: a fetch that ignores the signal and answers never has its body read", async (_name, run) => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const fetch = vi.fn(async () => {
      controller.abort(reason);
      return { status: 200, headers: new Headers(MARKED), arrayBuffer } as unknown as Response;
    });
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("listAll: a not-found page that settles after the abort rejects with the abort, not an empty listing", async () => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: vi.fn() });
    // listAll pages through client.listChanges; stand in for a page whose not-found answer lands just as
    // the caller aborts.
    client.listChanges = async () => {
      controller.abort(reason);
      throw new KiroMemoryError("not found", "ListMemoryChanges", "notFound", 404, "ResourceNotFoundException");
    };

    await expect(client.listAll({ signal: controller.signal })).rejects.toBe(reason);
  });

  it("listAll: a last page that settles after the abort rejects with the abort, not a listing", async () => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: vi.fn() });
    client.listChanges = async () => {
      controller.abort(reason);
      return { namespace: "KNOWLEDGE", to: "v1", changes: [] };
    };

    await expect(client.listAll({ signal: controller.signal })).rejects.toBe(reason);
  });

  it("listAll: an abort after a modeled not-found first page still rejects with the abort", async () => {
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort(reason);
      return cborResponse(404, { __type: "example.memoryservice#ResourceNotFoundException", message: "x" });
    });
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(client.listAll({ signal: controller.signal })).rejects.toBe(reason);
  });

  it("an un-aborted signal does not change a successful call", async () => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: okFetch() as unknown as typeof fetch });
    await expect(client.get("m", { signal: new AbortController().signal })).resolves.toMatchObject({ memoryId: "m" });
  });
});

describe("Kiro memory client: CBOR text keeps a leading U+FEFF", () => {
  const BOM = "\uFEFF";
  const memory = {
    ...MEMORY,
    content: `${BOM}leading`,
    title: `${BOM}title`,
    summary: `${BOM}summary`,
    topic: `${BOM}topic`,
    sessionId: `${BOM}session`,
    // The same text twice: a repeated string must decode identically each time.
    scopes: [`${BOM}scope`, `${BOM}scope`],
    // Two keys that differ only by the BOM: stripping it would merge (here: refuse) them.
    metadata: { [`${BOM}key`]: `${BOM}value`, key: "plain" },
  };

  it("returns GetMemory text exactly as Smithy's own decoder reads it", async () => {
    const response = { memory };
    const fetch = vi.fn(async () => cborResponse(200, response));
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    const read = await client.get("m");

    const smithy = (cbor.deserialize(cbor.serialize(response) as Uint8Array) as { memory: typeof memory }).memory;
    expect(read.content).toBe(smithy.content);
    expect(read.content.codePointAt(0)).toBe(0xfeff);
    expect(read).toMatchObject({
      title: smithy.title,
      summary: smithy.summary,
      topic: smithy.topic,
      sessionId: smithy.sessionId,
      scopes: smithy.scopes,
    });
    expect(read.metadata).toEqual({ [`${BOM}key`]: `${BOM}value`, key: "plain" });
    expect(Object.keys(read.metadata ?? {})).toHaveLength(2);
  });

  it("returns change-entry text exactly as sent", async () => {
    const { namespace: _ns, status: _s, createdAt: _c, sessionId: _sid, ...entry } = memory;
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        namespace: "KNOWLEDGE",
        to: "v1",
        changes: [{ type: "ADD", memoryId: "m", changedAt: 2, memory: entry }],
      }),
    );
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    const { memories } = await client.listAll();

    expect(memories[0]).toMatchObject({
      content: `${BOM}leading`,
      title: `${BOM}title`,
      scopes: [`${BOM}scope`, `${BOM}scope`],
    });
    expect(memories[0]?.metadata).toEqual({ [`${BOM}key`]: `${BOM}value`, key: "plain" });
  });
});

describe("Kiro memory client: response members are held to the service model's bounds", () => {
  const L = KIRO_MEMORY_LIMITS;
  const repeat = (length: number) => "a".repeat(length);
  const scopes = (count: number) => Array.from({ length: count }, (_, index) => `s${index}`);
  const metadata = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, "v"]));

  /** [label, member overrides, whether the service model allows them] */
  const members: Array<[string, Record<string, unknown>, boolean]> = [
    ["content at its bound", { content: repeat(L.contentMaxLength) }, true],
    ["content over its bound", { content: repeat(L.contentMaxLength + 1) }, false],
    // Smithy counts code points: 65,536 emoji are within the bound though their UTF-16 length is twice it.
    ["astral content at its code-point bound", { content: "😀".repeat(L.contentMaxLength) }, true],
    ["astral content over its code-point bound", { content: "😀".repeat(L.contentMaxLength + 1) }, false],
    ["a title at its bound", { title: repeat(L.textMaxLength) }, true],
    ["a title over its bound", { title: repeat(L.textMaxLength + 1) }, false],
    ["a summary over its bound", { summary: repeat(L.textMaxLength + 1) }, false],
    ["a topic at its bound", { topic: repeat(L.labelMaxLength) }, true],
    ["a topic over its bound", { topic: repeat(L.labelMaxLength + 1) }, false],
    ["a memory type over a label's bound", { memoryType: repeat(L.labelMaxLength + 1) }, false],
    ["scopes at their count", { scopes: scopes(L.maxScopes) }, true],
    ["scopes over their count", { scopes: scopes(L.maxScopes + 1) }, false],
    ["a scope at its bound", { scopes: [repeat(L.scopeMaxLength)] }, true],
    ["a scope over its bound", { scopes: [repeat(L.scopeMaxLength + 1)] }, false],
    ["metadata at its count", { metadata: metadata(L.maxMetadataEntries) }, true],
    ["metadata over its count", { metadata: metadata(L.maxMetadataEntries + 1) }, false],
    ["a metadata key at its bound", { metadata: { [repeat(L.metadataKeyMaxLength)]: "v" } }, true],
    ["a metadata key over its bound", { metadata: { [repeat(L.metadataKeyMaxLength + 1)]: "v" } }, false],
    ["a metadata value at its bound", { metadata: { k: repeat(L.metadataValueMaxLength) } }, true],
    ["a metadata value over its bound", { metadata: { k: repeat(L.metadataValueMaxLength + 1) } }, false],
  ];

  async function expectRead(read: () => Promise<unknown>, allowed: boolean, label: string): Promise<void> {
    const result = await settle(read());
    if (allowed) {
      expect(result, label).toBeUndefined();
    } else {
      expect(result, label).toBeInstanceOf(KiroMemoryError);
      expect((result as KiroMemoryError).kind, label).toBe("unavailable");
      expect((result as KiroMemoryError).message, label).toMatch(/modeled|more entries/);
    }
  }

  it.each([
    ...members,
    ["a session id at its bound", { sessionId: repeat(L.labelMaxLength) }, true],
    ["a session id over its bound", { sessionId: repeat(L.labelMaxLength + 1) }, false],
  ] as Array<[string, Record<string, unknown>, boolean]>)("GetMemory: %s", async (label, overrides, allowed) => {
    const fetch = vi.fn(async () => cborResponse(200, { memory: { ...MEMORY, ...overrides } }));
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await expectRead(() => client.get("m"), allowed, label);
  });

  it.each(members)("ListMemoryChanges change entry: %s", async (label, overrides, allowed) => {
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        namespace: "KNOWLEDGE",
        to: "v1",
        changes: [{ type: "ADD", memoryId: "m", changedAt: 2, memory: { memoryId: "m", updatedAt: 2, ...overrides } }],
      }),
    );
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await expectRead(() => client.listChanges(), allowed, label);
  });

  it.each([
    ["an over-long namespace", "N".repeat(L.namespaceMaxLength + 1)],
    ["a namespace outside the model's character set", "KNOW/LEDGE"],
  ])("refuses a memory or page carrying %s", async (_label, namespace) => {
    const getFetch = vi.fn(async () => cborResponse(200, { memory: { ...MEMORY, namespace } }));
    const getter = createKiroMemoryClient({ getCredential: () => IDC, fetch: getFetch as unknown as typeof fetch });
    await expect(getter.get("m")).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("namespace malformed"),
    });

    const listFetch = vi.fn(async () => cborResponse(200, { namespace, to: "v1", changes: [] }));
    const lister = createKiroMemoryClient({ getCredential: () => IDC, fetch: listFetch as unknown as typeof fetch });
    await expect(lister.listChanges()).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining("namespace malformed"),
    });
  });

  it("refuses an empty change-entry content, which the model's minimum forbids", async () => {
    const fetch = vi.fn(async () =>
      cborResponse(200, {
        namespace: "KNOWLEDGE",
        to: "v1",
        changes: [{ type: "ADD", memoryId: "m", changedAt: 2, memory: { memoryId: "m", updatedAt: 2, content: "" } }],
      }),
    );
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    await expect(client.listChanges()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses an over-long version or pagination token", async () => {
    for (const page of [
      { namespace: "KNOWLEDGE", to: repeat(L.versionTokenMaxLength + 1), changes: [] },
      { namespace: "KNOWLEDGE", to: "v1", changes: [], nextToken: repeat(L.paginationTokenMaxLength + 1) },
    ]) {
      const fetch = vi.fn(async () => cborResponse(200, page));
      const client = createKiroMemoryClient({
        getCredential: () => IDC,
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
      await expect(client.listChanges()).rejects.toMatchObject({ kind: "unavailable" });
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Kiro memory client: no request is sent after an abort, at any microtask boundary", () => {
  const OK: Record<string, () => unknown> = {
    PutMemory: () => ({ memoryId: "m" }),
    GetMemory: () => ({ memory: MEMORY }),
    DeleteMemory: () => ({}),
    ListMemoryChanges: () => ({ namespace: "KNOWLEDGE", to: "v1", changes: [] }),
  };
  type Run = (client: KiroMemoryClient, signal: AbortSignal) => Promise<unknown>;
  const calls: Array<[string, Run]> = [
    ["put", (client, signal) => client.put({ content: "c" }, signal)],
    ["get", (client, signal) => client.get("m", { signal })],
    ["delete", (client, signal) => client.delete("m", { signal })],
    ["listChanges", (client, signal) => client.listChanges({}, signal)],
    ["listAll", (client, signal) => client.listAll({ signal })],
  ];

  /** Abort after exactly `ticks` microtasks, so every await boundary in the call path gets its turn. */
  function abortAfterTicks(controller: AbortController, reason: unknown, ticks: number): void {
    let chain = Promise.resolve();
    for (let tick = 0; tick < ticks; tick++) chain = chain.then(() => undefined);
    void chain.then(() => controller.abort(reason));
  }

  it.each(calls)("%s: an abort landing between nested awaits never lets the request go out", async (_name, run) => {
    // Ticks 0..60 span the credential await, resolveCredential's return into call(), fetch, the body read,
    // and each public method's own resumption: an abort at any of them must stop a request not yet sent.
    for (let ticks = 0; ticks <= 60; ticks++) {
      const reason = new Error(`caller gave up at ${ticks}`);
      const controller = new AbortController();
      const sentAborted: boolean[] = [];
      const fetch = vi.fn(async (url: string, init?: RequestInit) => {
        sentAborted.push(init?.signal?.aborted === true);
        return cborResponse(200, OK[String(url.split("/").pop())]?.());
      });
      const client = createKiroMemoryClient({
        // An async credential source: its promise settles, then resolveCredential resumes, then call() does.
        getCredential: async () => IDC,
        fetch: fetch as unknown as typeof globalThis.fetch,
      });
      abortAfterTicks(controller, reason, ticks);
      const outcome = await settle(run(client, controller.signal));

      expect(sentAborted, `tick ${ticks}`).not.toContain(true);
      // Either the call finished before the abort, or it rejects with the caller's reason: nothing else.
      if (outcome !== undefined) expect(outcome, `tick ${ticks}`).toBe(reason);
    }
  });

  it.each(
    calls,
  )("%s: an abort after the credential promise settles, before call() resumes, sends nothing", async (_name, run) => {
    // The reviewer's ordering: the caller reacts to the credential promise itself, so the abort runs after
    // resolveCredential's continuation has been queued but before call() resumes from awaiting it.
    const reason = new Error("caller gave up");
    const controller = new AbortController();
    const fetch = vi.fn(async (url: string) => cborResponse(200, OK[String(url.split("/").pop())]?.()));
    const client = createKiroMemoryClient({
      getCredential: () => {
        const credential = Promise.resolve(IDC);
        // Registered after resolveCredential's own await (that runs once this returns), so it fires second.
        queueMicrotask(() => void credential.then(() => controller.abort(reason)));
        return credential;
      },
      fetch: fetch as unknown as typeof globalThis.fetch,
    });

    await expect(run(client, controller.signal)).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Kiro memory: an abort that lands while any caller resumes still wins", () => {
  // The reviewer's control, generalised: a valid AbortSignal whose Nth `aborted` read queues the abort, so
  // the abort lands right after whichever check made that read, i.e. while some caller is resuming from an
  // await. Whenever the call is still pending at the moment the abort fires, it must reject with the
  // signal's reason: a later continuation (a public method resuming from send(), a tool resuming from the
  // client) must look again rather than trust a check made deeper down.
  const realAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get as (
    this: AbortSignal,
  ) => boolean;
  const reason = new Error("caller gave up");
  const OK: Record<string, () => unknown> = {
    PutMemory: () => ({ memoryId: "m" }),
    GetMemory: () => ({ memory: MEMORY }),
    DeleteMemory: () => ({}),
    ListMemoryChanges: () => ({ namespace: "KNOWLEDGE", to: "v1", changes: [] }),
  };
  type Answer = "ok" | "server error" | "credential failure";
  type Run = (client: KiroMemoryClient, signal: AbortSignal) => Promise<unknown>;
  const direct: Array<[string, Run]> = [
    ["put", (client, signal) => client.put({ content: "c" }, signal)],
    ["get", (client, signal) => client.get("m", { signal })],
    ["delete", (client, signal) => client.delete("m", { signal })],
    ["listChanges", (client, signal) => client.listChanges({}, signal)],
    ["listAll", (client, signal) => client.listAll({ signal })],
  ];

  function clientFor(answer: Answer) {
    const fetch = vi.fn(async (url: string) =>
      answer === "server error"
        ? cborResponse(500, { __type: "InternalServerException", message: "boom" })
        : cborResponse(200, OK[String(url.split("/").pop())]?.()),
    );
    return createKiroMemoryClient({
      getCredential: async () => {
        if (answer === "credential failure") throw new Error("no token");
        return IDC;
      },
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
  }

  /** Run once with the abort queued by the `trip`th read of `aborted` (never, for Infinity). */
  async function attempt(start: (signal: AbortSignal) => Promise<unknown>, trip: number) {
    const controller = new AbortController();
    const signal = controller.signal;
    let reads = 0;
    Object.defineProperty(signal, "aborted", {
      get() {
        reads++;
        if (reads === trip) queueMicrotask(() => controller.abort(reason));
        return realAborted.call(signal);
      },
    });
    let call: Promise<unknown> | undefined;
    let pendingWhenAborted = false;
    // Dispatched synchronously by abort(): the promise's state then is the state the caller would observe.
    signal.addEventListener("abort", () => {
      pendingWhenAborted = call !== undefined && inspect(call).includes("<pending>");
    });
    call = start(signal);
    const outcome = await call.then(
      (value) => ({ settled: "resolved" as const, value }),
      (error: unknown) => ({ settled: "rejected" as const, value: error }),
    );
    // Let a still-queued abort fire, so a trip on the final read is checked too.
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { outcome, reads, pendingWhenAborted, aborted: realAborted.call(signal) };
  }

  async function sweep(start: (signal: AbortSignal) => Promise<unknown>) {
    const { reads, outcome: clean } = await attempt(start, Number.POSITIVE_INFINITY);
    // The un-aborted run is the control: the call works, and reads the signal at several boundaries.
    expect(reads).toBeGreaterThan(1);
    const late: number[] = [];
    for (let trip = 1; trip <= reads + 1; trip++) {
      const run = await attempt(start, trip);
      if (run.pendingWhenAborted && !(run.outcome.settled === "rejected" && run.outcome.value === reason)) {
        late.push(trip);
      }
    }
    return { clean, late };
  }

  for (const answer of ["ok", "server error", "credential failure"] as const) {
    it.each(direct)(`%s (${answer}): never settles any other way once the abort has landed`, async (_name, run) => {
      const client = clientFor(answer);
      const { clean, late } = await sweep((signal) => run(client, signal));
      expect(clean.settled).toBe(answer === "ok" ? "resolved" : "rejected");
      expect(late, "reads after which the abort was not observed").toEqual([]);
    });
  }

  const tools: Array<[string, Record<string, unknown>]> = [
    ["kiro_memory_save", { content: "c" }],
    ["kiro_memory_get", { memoryId: "m" }],
    ["kiro_memory_list", {}],
    ["kiro_memory_delete", { memoryId: "m" }],
  ];
  type ExecutableTool = { execute: (id: string, params: unknown, signal?: AbortSignal) => Promise<unknown> };

  for (const answer of ["ok", "server error"] as const) {
    it.each(tools)(`%s (${answer}): reports no result once the abort has landed`, async (name, params) => {
      const registered = new Map<string, ExecutableTool>();
      registerKiroMemoryTools(
        { registerTool: (tool: Tool) => registered.set(tool.name, tool as unknown as ExecutableTool) } as never,
        {
          loadConfig: () => ({ enabled: true }),
          resolveCredential: () => IDC,
          createClient: () => clientFor(answer),
        },
      );
      const tool = registered.get(name) as ExecutableTool;
      const { clean, late } = await sweep((signal) => tool.execute("t", params, signal));
      expect(clean.settled).toBe(answer === "ok" ? "resolved" : "rejected");
      expect(late, "reads after which the abort was not observed").toEqual([]);
    });
  }
});

describe("Kiro memory client: request lengths are counted in code points, as Smithy counts them", () => {
  const L = KIRO_MEMORY_LIMITS;
  const astral = (count: number) => "😀".repeat(count);

  /** [label, put input at the bound, put input one over it] */
  const fields: Array<[string, (count: number) => Record<string, unknown>, number]> = [
    ["content", (n) => ({ content: astral(n) }), L.contentMaxLength],
    ["title", (n) => ({ content: "c", title: astral(n) }), L.textMaxLength],
    ["summary", (n) => ({ content: "c", summary: astral(n) }), L.textMaxLength],
    ["topic", (n) => ({ content: "c", topic: astral(n) }), L.labelMaxLength],
    ["sessionId", (n) => ({ content: "c", sessionId: astral(n) }), L.labelMaxLength],
    ["a scope", (n) => ({ content: "c", scopes: [astral(n)] }), L.scopeMaxLength],
    ["a metadata key", (n) => ({ content: "c", metadata: { [astral(n)]: "v" } }), L.metadataKeyMaxLength],
    ["a metadata value", (n) => ({ content: "c", metadata: { k: astral(n) } }), L.metadataValueMaxLength],
  ];

  function client() {
    const fetch = vi.fn(async () => cborResponse(200, { memoryId: "m" }));
    return { fetch, memory: createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as never }) };
  }

  it.each(fields)("put: %s at its code-point bound is sent; one over is refused locally", async (label, input, max) => {
    const atBound = client();
    await expect(atBound.memory.put(input(max) as unknown as KiroPutMemoryInput), label).resolves.toEqual({
      memoryId: "m",
    });
    expect(atBound.fetch, label).toHaveBeenCalledTimes(1);
    // The bytes on the wire are the caller's text, unchanged.
    expect(JSON.stringify(sentBody(atBound.fetch)), label).toContain(astral(max));

    const over = client();
    await expect(over.memory.put(input(max + 1) as unknown as KiroPutMemoryInput), label).rejects.toMatchObject({
      kind: "invalid",
    });
    expect(over.fetch, label).not.toHaveBeenCalled();
  });

  it("delete: a retiredReason at its code-point bound is sent; one over is refused locally", async () => {
    const max = L.retiredReasonMaxLength;
    const fetch = vi.fn(async () => cborResponse(200, {}));
    const memory = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as never });
    await expect(memory.delete("m", { retiredReason: astral(max) })).resolves.toBeUndefined();
    await expect(memory.delete("m", { retiredReason: astral(max + 1) })).rejects.toMatchObject({ kind: "invalid" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps identifiers to ASCII: an astral memory id or namespace is refused locally", async () => {
    const { fetch, memory } = client();
    await expect(memory.put({ content: "c", memoryId: astral(1) })).rejects.toMatchObject({ kind: "invalid" });
    await expect(memory.put({ content: "c", namespace: astral(1) })).rejects.toMatchObject({ kind: "invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("kiro_memory_save's schema accepts and refuses at the same code-point bounds", () => {
    const tools = new Map<string, Tool>();
    registerKiroMemoryTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI, {
      loadConfig: () => ({ enabled: true }),
      resolveCredential: () => IDC,
    });
    const save = tools.get("kiro_memory_save") as Tool;
    const check = (args: Record<string, unknown>) =>
      settleSync(() => validateToolArguments(save, { type: "toolCall", id: "t", name: save.name, arguments: args }));

    for (const [label, input, max] of fields.filter(([, input]) => {
      const keys = Object.keys(input(1));
      return keys.every((key) => ["content", "title", "summary", "scopes"].includes(key));
    })) {
      expect(check(input(max)), label).toBeUndefined();
      expect(check(input(max + 1)), label).toBeInstanceOf(Error);
    }
  });
});

function settleSync(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}
