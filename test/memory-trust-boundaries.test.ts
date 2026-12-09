import { inspect } from "node:util";
import { cbor } from "@smithy/core/cbor";
import { describe, expect, it, vi } from "vitest";
import {
  createKiroMemoryClient,
  KIRO_MEMORY_LIMITS,
  type KiroMemoryClient,
  type KiroMemoryCredential,
  KiroMemoryError,
  kiroMemoryIdpHeader,
} from "../src/memory.js";

// Contract tests for the values a memory call trusts least: the credential's own fields, what an injected
// body reader returns, a caller abort racing a transport failure, and map keys named after
// Object.prototype members. Each case runs the public client end to end.

const PROFILE_ARN = "arn:aws:codewhisperer:us-east-1:123456789012:profile/TEST";
const TOKEN = "test-access-token-SECRET";
const IDC: KiroMemoryCredential = { access: TOKEN, profileArn: PROFILE_ARN, authMethod: "idc" };
const MARKED = { "smithy-protocol": "rpc-v2-cbor", "content-type": "application/cbor" };

function cborResponse(status: number, body: unknown): Response {
  return new Response(cbor.serialize(body) as Uint8Array<ArrayBuffer>, { status, headers: MARKED });
}

function expectNoSecrets(error: unknown): void {
  const rendered = [inspect(error, { depth: 10 }), JSON.stringify(error), String(error)].join("\n");
  for (const secret of [TOKEN, PROFILE_ARN, "PRIVATE-MEMORY-BODY"]) expect(rendered).not.toContain(secret);
}

function settle<T>(promise: Promise<T>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("Kiro memory client: credential fields bind the identity sent", () => {
  /** Run one put with the given credential; report the headers sent, or the local refusal. */
  async function attempt(credential: unknown) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => cborResponse(200, { memoryId: "m" }));
    const client = createKiroMemoryClient({
      getCredential: () => credential as KiroMemoryCredential,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const error = (await settle(client.put({ content: "c" }))) as KiroMemoryError | undefined;
    const headers = fetch.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    return { error, headers, sent: fetch.mock.calls.length > 0 };
  }

  const externalIdpToken = `h.${Buffer.from(JSON.stringify({ aud: "api://kiro" })).toString("base64url")}.s`;

  it.each([
    ["a numeric authMethod", { access: TOKEN, authMethod: 7, profileArn: PROFILE_ARN }],
    ["a null authMethod", { access: TOKEN, authMethod: null, profileArn: PROFILE_ARN }],
    ["an object authMethod", { access: TOKEN, authMethod: { toString: () => "idc" }, profileArn: PROFILE_ARN }],
    ["an unknown authMethod", { access: TOKEN, authMethod: "Internal", profileArn: PROFILE_ARN }],
    ["a numeric profileArn", { access: TOKEN, authMethod: "idc", profileArn: 1 }],
    ["a numeric startUrl", { access: TOKEN, authMethod: "idc", profileArn: PROFILE_ARN, startUrl: 1 }],
    ["a numeric socialProvider", { access: TOKEN, authMethod: "desktop", socialProvider: 1 }],
    ["an unknown socialProvider", { access: TOKEN, authMethod: "desktop", socialProvider: "facebook" }],
    ["an inherited socialProvider name", { access: TOKEN, authMethod: "desktop", socialProvider: "constructor" }],
    ["an array access", { access: [TOKEN], authMethod: "idc", profileArn: PROFILE_ARN }],
    ["IdC and no profile ARN", { access: TOKEN, authMethod: "idc" }],
    ["no auth method and no profile ARN", { access: TOKEN }],
    ["IdC and a blank profile ARN", { access: TOKEN, authMethod: "idc", profileArn: "" }],
    ["external IdP and no profile ARN", { access: TOKEN, authMethod: "external-idp" }],
    ["an external IdP token and no profile ARN", { access: externalIdpToken }],
    ["an external IdP token under IdC", { access: externalIdpToken, authMethod: "idc", profileArn: PROFILE_ARN }],
    [
      "a social provider on an IdC sign-in",
      { access: TOKEN, authMethod: "idc", profileArn: PROFILE_ARN, socialProvider: "google" },
    ],
    ["a social provider and no auth method", { access: TOKEN, profileArn: PROFILE_ARN, socialProvider: "github" }],
    ["the apikey auth method", { access: "opaque-token", authMethod: "apikey", profileArn: PROFILE_ARN }],
  ])("refuses a credential with %s locally, sending nothing", async (label, credential) => {
    const { error, sent } = await attempt(credential);

    expect(error, label).toBeInstanceOf(KiroMemoryError);
    expect(error?.kind, label).toBe("unauthorized");
    expect(error?.status, label).toBeUndefined();
    expect(sent, label).toBe(false);
    expectNoSecrets(error);
    expect(kiroMemoryIdpHeader(credential as KiroMemoryCredential), label).toBeUndefined();
  });

  it("names an unknown social provider in the refusal", async () => {
    const { error } = await attempt({ access: TOKEN, authMethod: "desktop", socialProvider: "facebook" });

    expect(error?.message).toBe("Kiro memory PutMemory was given a credential with an unknown social provider");
  });

  it("names the missing profile ARN in the refusal", async () => {
    const { error } = await attempt({ access: TOKEN, authMethod: "idc" });

    expect(error?.message).toBe(
      "Kiro memory PutMemory needs the sign-in's Kiro profile ARN, which the service requires for AWSIdC",
    );
  });

  it.each([
    ["IdC with a profile", { access: TOKEN, authMethod: "idc", profileArn: PROFILE_ARN }, "AWSIdC", PROFILE_ARN],
    ["no auth method with a profile", { access: TOKEN, profileArn: PROFILE_ARN }, "AWSIdC", PROFILE_ARN],
    [
      "Builder ID by start URL, no profile",
      { access: TOKEN, authMethod: "idc", startUrl: "https://view.awsapps.com/start" },
      "BuilderId",
      undefined,
    ],
    [
      "external IdP with a profile",
      { access: TOKEN, authMethod: "external-idp", profileArn: PROFILE_ARN },
      "ExternalOIDC",
      PROFILE_ARN,
    ],
    [
      "an external IdP token with a profile",
      { access: externalIdpToken, profileArn: PROFILE_ARN },
      "ExternalOIDC",
      PROFILE_ARN,
    ],
    ["Google, no profile", { access: TOKEN, authMethod: "desktop", socialProvider: "Google" }, "Google", undefined],
    [
      "GitHub with a profile",
      { access: TOKEN, authMethod: "desktop", socialProvider: "github", profileArn: PROFILE_ARN },
      "Github",
      PROFILE_ARN,
    ],
  ])("sends %s as the identity it names", async (label, credential, idp, profile) => {
    const { error, headers } = await attempt(credential);

    expect(error, label).toBeUndefined();
    expect(headers?.["X-Kiro-Idp"], label).toBe(idp);
    expect(headers?.["X-Kiro-Profile-Arn"], label).toBe(profile);
  });
});

describe("Kiro memory client: body readers and CBOR that are not a structure", () => {
  /** A marked 200 (or other status) whose body reader resolves `value()`. */
  const answering = (value: () => unknown, status = 200) =>
    (async () => {
      const response = new Response(null, { status, headers: MARKED });
      response.arrayBuffer = (async () => value()) as never;
      return response;
    }) as unknown as typeof fetch;
  /** A marked 200 carrying these exact CBOR bytes. */
  const raw = (bytes: number[]) =>
    (async () => new Response(new Uint8Array(bytes), { status: 200, headers: MARKED })) as unknown as typeof fetch;

  it.each([
    ["null", () => null],
    ["undefined", () => undefined],
    ["a string", () => ""],
    ["a number", () => 0],
    ["a plain object", () => ({})],
    ["an object claiming ArrayBuffer's prototype", () => Object.create(ArrayBuffer.prototype)],
    ["an object with ArrayBuffer's toStringTag", () => ({ [Symbol.toStringTag]: "ArrayBuffer", byteLength: 0 })],
    ["an array", () => []],
    ["a Uint8Array", () => new Uint8Array(0)],
    ["a Buffer", () => Buffer.alloc(0)],
    ["a DataView", () => new DataView(new ArrayBuffer(0))],
  ])("refuses a body reader resolving %s instead of reporting a delete", async (label, value) => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: answering(value) });

    const error = (await settle(client.delete("x"))) as KiroMemoryError | undefined;

    expect(error, label).toBeInstanceOf(KiroMemoryError);
    expect(error?.kind, label).toBe("unavailable");
  });

  it("accepts the service's empty success body for a delete", async () => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: answering(() => new ArrayBuffer(0)) });

    await expect(client.delete("x")).resolves.toBeUndefined();
  });

  it("accepts an empty CBOR map as DeleteMemory's empty structure", async () => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: raw([0xa0]) });

    await expect(client.delete("x")).resolves.toBeUndefined();
  });

  it.each([
    ["an empty byte string", [0x40]],
    ["a byte string", [0x43, 1, 2, 3]],
    ["an indefinite byte string", [0x5f, 0x41, 1, 0xff]],
    ["a list", [0x80]],
    ["a text string", [0x60]],
    ["an integer", [0x00]],
    ["null", [0xf6]],
    ["true", [0xf5]],
    ["a tagged empty map", [0xc1, 0xa0]],
    ["a tagged byte string (typed array tag)", [0xd8, 0x40, 0x40]],
    ["undefined (simple 23)", [0xf7]],
    ["an unassigned simple value", [0xf0]],
    ["an empty map followed by trailing bytes", [0xa0, 0x00]],
    ["a map repeating a key", [0xa2, 0x61, 0x61, 0x00, 0x61, 0x61, 0x00]],
    ["a map with a non-text key", [0xa1, 0x00, 0x00]],
    ["a truncated map", [0xa1, 0x61]],
    ["invalid UTF-8 text", [0xa1, 0x61, 0x61, 0x61, 0xff]],
    ["a lone break", [0xff]],
  ])("refuses a DeleteMemory body that decodes to %s", async (label, bytes) => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: raw(bytes) });

    const error = (await settle(client.delete("x"))) as KiroMemoryError | undefined;

    expect(error, label).toBeInstanceOf(KiroMemoryError);
    expect(error?.kind, label).toBe("unavailable");
  });

  it.each([
    ["PutMemory", (m: KiroMemoryClient) => m.put({ content: "c" })],
    ["GetMemory", (m: KiroMemoryClient) => m.get("x")],
    ["ListMemoryChanges", (m: KiroMemoryClient) => m.listChanges()],
  ])("refuses a %s answer that is a byte string", async (label, call) => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: raw([0x40]) });

    await expect(call(client), label).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("refuses a modeled not-found whose body reader resolves null, so listAll is not empty", async () => {
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: answering(() => null, 404) });

    await expect(client.listAll()).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("reads a nested structure, a list and big integers like Smithy's decoder", async () => {
    const memory = {
      memoryId: "m-1",
      namespace: "KNOWLEDGE",
      content: "c — ünïcode",
      status: "active",
      createdAt: 1_790_000_000_000,
      updatedAt: 1_790_000_000_001,
      scopes: ["a", "b"],
      metadata: { k: "v" },
    };
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: (async () => cborResponse(200, { memory })) as unknown as typeof fetch,
    });

    await expect(client.get("m-1")).resolves.toEqual(memory);
  });
});

describe("Kiro memory client: an abort racing a transport failure", () => {
  const secretError = () => new Error(`PRIVATE-MEMORY-BODY Bearer ${TOKEN} ${PROFILE_ARN}`);

  /** A fetch that aborts the signal and then fails, in fetch itself or in the body read. */
  function racing(controller: AbortController, reason: unknown, inFetch: boolean) {
    return vi.fn(async () => {
      if (inFetch) {
        controller.abort(reason);
        throw secretError();
      }
      const response = new Response(null, { status: 200, headers: MARKED });
      response.arrayBuffer = async () => {
        controller.abort(reason);
        throw secretError();
      };
      return response;
    });
  }

  it.each([
    ["fetch", true],
    ["the body read", false],
  ])("rejects with the signal's reason, not the error %s threw", async (_label, inFetch) => {
    const reason = new DOMException("stopped by caller", "AbortError");
    for (const call of [
      (m: KiroMemoryClient, signal: AbortSignal): Promise<unknown> => m.get("x", { signal }),
      (m: KiroMemoryClient, signal: AbortSignal) => m.put({ content: "PRIVATE-MEMORY-BODY" }, signal),
      (m: KiroMemoryClient, signal: AbortSignal) => m.delete("x", { signal }),
      (m: KiroMemoryClient, signal: AbortSignal) => m.listChanges(undefined, signal),
      (m: KiroMemoryClient, signal: AbortSignal) => m.listAll({ signal }),
    ]) {
      const controller = new AbortController();
      const fetch = racing(controller, reason, inFetch);
      const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

      const error = await settle(call(client, controller.signal));

      expect(error).toBe(reason);
      expectNoSecrets(error);
    }
  });

  it("rejects with the signal's default AbortError when aborted without a reason", async () => {
    const controller = new AbortController();
    const fetch = racing(controller, undefined, true);
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = await settle(client.get("x", { signal: controller.signal }));

    expect(error).toBe(controller.signal.reason);
    expect((error as DOMException).name).toBe("AbortError");
    expectNoSecrets(error);
  });

  it("summarises a transport failure when the signal has not fired", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      throw secretError();
    });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = await settle(client.get("x", { signal: controller.signal }));

    expect(error).toBeInstanceOf(KiroMemoryError);
    expect((error as KiroMemoryError).kind).toBe("unavailable");
    expectNoSecrets(error);
  });

  it("does not let a throwing reason getter on the signal escape", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      Object.defineProperty(controller.signal, "reason", {
        get: () => {
          throw secretError();
        },
      });
      throw secretError();
    });
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: fetch as typeof globalThis.fetch });

    const error = await settle(client.get("x", { signal: controller.signal }));

    expect((error as DOMException).name).toBe("AbortError");
    expectNoSecrets(error);
  });
});

describe("Kiro memory client: map keys named after Object.prototype members", () => {
  /** A fetch capturing each request body, answering PutMemory success. */
  function capturing() {
    const bodies: Uint8Array[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(init?.body as Uint8Array);
      return cborResponse(200, { memoryId: "m" });
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, bodies, calls: fetch };
  }

  /** Find a CBOR text key in the encoded body, independent of any JS decoder. */
  function encodesKey(body: Uint8Array, key: string): boolean {
    const needle = Buffer.concat([Buffer.from([0x60 + key.length]), Buffer.from(key)]);
    return Buffer.from(body).includes(needle);
  }

  it.each([
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ])("sends a %s metadata key as an ordinary entry", async (key) => {
    const sink = capturing();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: sink.fetch });
    const metadata = JSON.parse(`{${JSON.stringify(key)}:"valid","other":"x"}`) as Record<string, string>;

    await client.put({ content: "c", metadata });

    expect(encodesKey(sink.bodies[0], key)).toBe(true);
    expect(encodesKey(sink.bodies[0], "valid")).toBe(true);
    expect(encodesKey(sink.bodies[0], "other")).toBe(true);
  });

  it.each([
    ["an object", { nested: "x" }],
    ["a number", 1],
    ["null", null],
    ["an array", ["x"]],
  ])("refuses a __proto__ metadata value that is %s, sending nothing", async (label, value) => {
    const sink = capturing();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: sink.fetch });
    const metadata = JSON.parse(`{"__proto__":${JSON.stringify(value)}}`) as Record<string, string>;

    await expect(client.put({ content: "c", metadata }), label).rejects.toMatchObject({ kind: "invalid" });
    expect(sink.calls, label).not.toHaveBeenCalled();
  });

  it("counts a __proto__ key toward the entry limit", async () => {
    const sink = capturing();
    const client = createKiroMemoryClient({ getCredential: () => IDC, fetch: sink.fetch });
    const others = Array.from({ length: KIRO_MEMORY_LIMITS.maxMetadataEntries }, (_, i) => `"k${i}":"v"`);
    const metadata = JSON.parse(`{"__proto__":"v",${others.join(",")}}`) as Record<string, string>;

    await expect(client.put({ content: "c", metadata })).rejects.toMatchObject({ kind: "invalid" });
    expect(sink.calls).not.toHaveBeenCalled();
  });

  /** A GetMemory answer whose metadata map is encoded by hand, so a __proto__ key really is on the wire. */
  function getAnswer(metadataEntries: Array<[string, number[]]>) {
    const text = (value: string) => [0x60 + Buffer.byteLength(value), ...Buffer.from(value)];
    const fields: Array<[string, number[]]> = [
      ["memoryId", text("m-1")],
      ["namespace", text("KNOWLEDGE")],
      ["content", text("c")],
      ["status", text("active")],
      ["createdAt", [0x01]],
      ["updatedAt", [0x02]],
      ["metadata", [0xa0 + metadataEntries.length, ...metadataEntries.flatMap(([k, v]) => [...text(k), ...v])]],
    ];
    const memory = [0xa0 + fields.length, ...fields.flatMap(([k, v]) => [...text(k), ...v])];
    const bytes = [0xa1, ...text("memory"), ...memory];
    return (async () =>
      new Response(new Uint8Array(bytes), { status: 200, headers: MARKED })) as unknown as typeof fetch;
  }

  it("reads a __proto__ metadata key the service returns as an ordinary entry", async () => {
    const text = (value: string) => [0x60 + value.length, ...Buffer.from(value)];
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: getAnswer([
        ["__proto__", text("from-service")],
        ["k", text("v")],
      ]),
    });

    const got = await client.get("m-1");

    expect(Object.keys(got.metadata ?? {}).sort()).toEqual(["__proto__", "k"]);
    expect(Object.getOwnPropertyDescriptor(got.metadata, "__proto__")?.value).toBe("from-service");
    expect(Object.getPrototypeOf(got.metadata)).toBe(Object.prototype);
  });

  it("refuses a returned __proto__ metadata value that is not a string", async () => {
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: getAnswer([["__proto__", [0xa1, 0x61, 0x78, 0x61, 0x79]]]),
    });

    await expect(client.get("m-1")).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("does not let a returned __proto__ structure member reparent the response", async () => {
    // {"__proto__": {"memory": {...}}} must not make `memory` appear through the prototype chain.
    const text = (value: string) => [0x60 + value.length, ...Buffer.from(value)];
    const inner = [0xa1, ...text("memoryId"), ...text("m-1")];
    const bytes = [0xa1, ...text("__proto__"), 0xa1, ...text("memory"), ...inner];
    const client = createKiroMemoryClient({
      getCredential: () => IDC,
      fetch: (async () =>
        new Response(new Uint8Array(bytes), { status: 200, headers: MARKED })) as unknown as typeof fetch,
    });

    await expect(client.get("m-1")).rejects.toMatchObject({ kind: "unavailable" });
  });
});
