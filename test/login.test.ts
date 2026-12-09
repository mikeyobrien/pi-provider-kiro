import { get } from "node:http";
import type { OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { interactiveLogin, runSocialLoginFlow } from "../src/login.js";
import type { KiroCredentials } from "../src/oauth.js";
import { BUILDER_ID_PROFILE_ARN, BUILDER_ID_START_URL } from "../src/oauth.js";

vi.mock("../src/kiro-cli.js", () => ({
  getKiroCliCredentials: vi.fn(() => undefined),
  getKiroCliCredentialsAllowExpired: vi.fn(() => undefined),
  getKiroCliSocialToken: vi.fn(() => undefined),
  getKiroCliSocialTokenAllowExpired: vi.fn(() => undefined),
  saveKiroCliCredentials: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));

// Mock login-ui — no ctx available in tests, return null to exercise fallback
vi.mock("../src/login-ui.js", () => ({
  showLoginUI: vi.fn(() => Promise.resolve(null)),
  setExtensionContext: vi.fn(),
  hasExtensionContext: vi.fn(() => false),
  showWaitingUI: vi.fn((_callbacks: unknown, _choice: unknown, runAuth: (c: unknown) => unknown) =>
    runAuth(_callbacks),
  ),
}));

function makeCallbacks(...responses: string[]): OAuthLoginCallbacks & { onAuth: ReturnType<typeof vi.fn> } {
  const onPrompt = vi.fn();
  for (const r of responses) onPrompt.mockResolvedValueOnce(r);
  onPrompt.mockResolvedValue("");
  return {
    onAuth: vi.fn(),
    onDeviceCode: vi.fn(),
    onPrompt,
    onProgress: vi.fn(),
    onSelect: vi.fn(),
    signal: new AbortController().signal,
  } as OAuthLoginCallbacks & { onAuth: ReturnType<typeof vi.fn> };
}

function mockBuilderIdFetch() {
  return vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "cid", clientSecret: "csec" }) })
    .mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          verificationUri: "https://device.sso.us-east-1.amazonaws.com",
          verificationUriComplete: "https://device.sso.us-east-1.amazonaws.com?code=ABCD",
          userCode: "ABCD-1234",
          deviceCode: "dc",
          interval: 1,
          expiresIn: 10,
        }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 }),
    });
}

// us-east-1 device_authorization fails (wrong region), eu-west-1 succeeds
function mockIdcAutoDetectFetch() {
  return vi
    .fn()
    .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "c1", clientSecret: "s1" }) }) // us-east-1 register
    .mockResolvedValueOnce({ ok: false, status: 400 }) // us-east-1 device_auth → wrong region
    .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "c2", clientSecret: "s2" }) }) // eu-west-1 register
    .mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          verificationUri: "u",
          verificationUriComplete: "u?code=X",
          userCode: "X",
          deviceCode: "dc",
          interval: 1,
          expiresIn: 10,
        }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 }),
    });
}

describe("Feature 10: Interactive Login", () => {
  describe("method selection (prompt 1)", () => {
    it("blank/1 → Builder ID", async () => {
      const mockFetch = mockBuilderIdFetch();
      vi.stubGlobal("fetch", mockFetch);
      const creds = await interactiveLogin(makeCallbacks(""));
      expect(JSON.parse(mockFetch.mock.calls[1][1].body).startUrl).toBe(BUILDER_ID_START_URL);
      expect((creds as KiroCredentials).region).toBe("us-east-1");
      expect((creds as KiroCredentials).profileArn).toBe(BUILDER_ID_PROFILE_ARN);
      vi.unstubAllGlobals();
    });

    it("TUI: google → kiro-cli Google", async () => {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "google" });
      const { getKiroCliSocialToken, getKiroCliCredentials } = await import("../src/kiro-cli.js");
      vi.mocked(getKiroCliSocialToken).mockReturnValueOnce(undefined);
      vi.mocked(getKiroCliCredentials).mockReturnValueOnce({
        refresh: "rt|desktop",
        access: "at",
        expires: Date.now() + 3600000,
        clientId: "",
        clientSecret: "",
        region: "us-east-1",
        authMethod: "desktop",
      });
      expect(((await interactiveLogin(makeCallbacks(""))) as KiroCredentials).authMethod).toBe("desktop");
    });

    it("TUI: github → kiro-cli GitHub", async () => {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "github" });
      const { getKiroCliSocialToken, getKiroCliCredentials } = await import("../src/kiro-cli.js");
      vi.mocked(getKiroCliSocialToken).mockReturnValueOnce(undefined);
      vi.mocked(getKiroCliCredentials).mockReturnValueOnce({
        refresh: "rt|desktop",
        access: "at",
        expires: Date.now() + 3600000,
        clientId: "",
        clientSecret: "",
        region: "us-east-1",
        authMethod: "desktop",
      });
      expect(((await interactiveLogin(makeCallbacks(""))) as KiroCredentials).authMethod).toBe("desktop");
    });

    it("TUI: builder-id → Builder ID flow", async () => {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "builder-id" });
      vi.stubGlobal("fetch", mockBuilderIdFetch());
      const creds = await interactiveLogin(makeCallbacks(""));
      expect((creds as KiroCredentials).region).toBe("us-east-1");
      vi.unstubAllGlobals();
    });

    it("TUI: idc → IdC flow with auto-detect", async () => {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "idc", startUrl: "https://mycompany.awsapps.com/start" });
      vi.stubGlobal("fetch", mockIdcAutoDetectFetch());
      const creds = await interactiveLogin(makeCallbacks(""));
      expect((creds as KiroCredentials).region).toBe("eu-west-1");
      expect((creds as KiroCredentials).profileArn).toBeUndefined();
      vi.unstubAllGlobals();
    });

    it("TUI: idc → a failing region probe falls open to the next region", async () => {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "idc", startUrl: "https://mycompany.awsapps.com/start" });
      // us-east-1 register throws (timeout/DNS); probing must continue to eu-west-1.
      const mockFetch = vi.fn();
      mockFetch
        .mockRejectedValueOnce(new Error("The operation was aborted due to timeout"))
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "c2", clientSecret: "s2" }) })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              verificationUri: "u",
              verificationUriComplete: "u?code=X",
              userCode: "X",
              deviceCode: "dc",
              interval: 1,
              expiresIn: 10,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 }),
        });
      vi.stubGlobal("fetch", mockFetch);
      const creds = await interactiveLogin(makeCallbacks(""));
      expect((creds as KiroCredentials).region).toBe("eu-west-1");
      vi.unstubAllGlobals();
    });

    it("TUI: null (cancelled) → falls back to onPrompt", async () => {
      // showLoginUI returns null (default mock), so fallback fires
      vi.stubGlobal("fetch", mockBuilderIdFetch());
      const creds = await interactiveLogin(makeCallbacks(""));
      expect((creds as KiroCredentials).region).toBe("us-east-1");
      vi.unstubAllGlobals();
    });

    it("fallback: invalid non-URL input → throws", async () => {
      vi.stubGlobal("fetch", vi.fn());
      await expect(interactiveLogin(makeCallbacks("notaurl"))).rejects.toThrow("Invalid input");
      vi.unstubAllGlobals();
    });
  });

  describe("fallback — onPrompt path (no TUI ctx)", () => {
    it("URL → auto-detects region", async () => {
      vi.stubGlobal("fetch", mockIdcAutoDetectFetch());
      const creds = await interactiveLogin(makeCallbacks("https://mycompany.awsapps.com/start"));
      expect((creds as KiroCredentials).region).toBe("eu-west-1");
      vi.unstubAllGlobals();
    });

    it("blank → Builder ID", async () => {
      vi.stubGlobal("fetch", mockBuilderIdFetch());
      const creds = await interactiveLogin(makeCallbacks(""));
      expect((creds as KiroCredentials).region).toBe("us-east-1");
      vi.unstubAllGlobals();
    });

    it("all regions fail → throws helpful error", async () => {
      let call = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation(() => {
          call++;
          if (call % 2 === 1)
            return Promise.resolve({ ok: true, json: () => Promise.resolve({ clientId: "c", clientSecret: "s" }) });
          return Promise.resolve({ ok: false, status: 400 });
        }),
      );
      await expect(interactiveLogin(makeCallbacks("https://unknown.awsapps.com/start"))).rejects.toThrow(
        "Could not find",
      );
      vi.unstubAllGlobals();
    });
  });

  describe("device code polling", () => {
    it("throws on cancelled signal", async () => {
      const ac = new AbortController();
      ac.abort();
      const callbacks = { ...makeCallbacks(""), signal: ac.signal };
      vi.stubGlobal("fetch", mockBuilderIdFetch());
      await expect(interactiveLogin(callbacks)).rejects.toThrow("cancelled");
      vi.unstubAllGlobals();
    });

    it("increases polling interval on slow_down", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "c", clientSecret: "s" }) })
          .mockResolvedValueOnce({
            ok: true,
            json: () =>
              Promise.resolve({
                verificationUri: "u",
                verificationUriComplete: "u",
                userCode: "X",
                deviceCode: "d",
                interval: 1,
                expiresIn: 30,
              }),
          })
          .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ error: "slow_down" }) })
          .mockResolvedValueOnce({
            ok: true,
            json: () => Promise.resolve({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 }),
          }),
      );
      expect(((await interactiveLogin(makeCallbacks(""))) as KiroCredentials).access).toBe("at");
      vi.unstubAllGlobals();
    });
  });

  // Issue #180: the web sign-in hands back the Identity Center region the user
  // chose there; it goes into OIDC hostnames and the stored credential.
  describe("web login IAM Identity Center callback", () => {
    it("uses a mis-cased idc_region lower-cased", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ clientId: "c1", clientSecret: "s1" }) })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              verificationUri: "u",
              verificationUriComplete: "u?code=X",
              userCode: "X",
              deviceCode: "dc",
              interval: 1,
              expiresIn: 10,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 }),
        });
      vi.stubGlobal("fetch", fetchMock);
      const callbacks = makeCallbacks();
      callbacks.onAuth.mockImplementationOnce(({ url }: { url: string }) => {
        const state = new URL(url).searchParams.get("state") ?? "";
        const query = new URLSearchParams({
          state,
          issuer_url: "https://example-tenant.awsapps.com/start",
          idc_region: "Eu-West-1",
        });
        get(`http://127.0.0.1:3128/?${query}`, (res) => res.resume());
      });

      const creds = (await runSocialLoginFlow(callbacks)) as KiroCredentials;

      expect(fetchMock.mock.calls[0][0]).toBe("https://oidc.eu-west-1.amazonaws.com/client/register");
      expect(creds.region).toBe("eu-west-1");
      vi.unstubAllGlobals();
    });
  });

  // The visible "Web Login" option. Drives the real localhost callback server; only the token
  // exchange is stubbed. The credential it yields must authenticate a memory call, which needs
  // X-Kiro-Idp, so it has to record which social provider signed in.
  describe("Web Login (portal) → memory identity", () => {
    async function webLogin(callbackQuery: (state: string) => string) {
      const { showLoginUI } = await import("../src/login-ui.js");
      vi.mocked(showLoginUI).mockResolvedValueOnce({ method: "personal" });
      const { get } = await import("node:http");
      // A fresh, unpooled connection: a kept-alive socket would reach the previous test's server.
      const hitCallback = (path: string) =>
        new Promise<void>((resolve, reject) => {
          get({ host: "localhost", port: 3128, path, agent: false }, (res) => {
            res.resume();
            res.on("end", resolve);
          }).on("error", reject);
        });
      const exchange = vi.fn(async () => ({
        ok: true,
        json: () => Promise.resolve({ accessToken: "portal-at", refreshToken: "portal-rt", expiresIn: 3600 }),
      }));
      vi.stubGlobal("fetch", exchange);
      const callbacks = makeCallbacks("");
      callbacks.onAuth.mockImplementation(async ({ url }: { url: string }) => {
        const state = new URL(url).searchParams.get("state") ?? "";
        await hitCallback(`/oauth/callback?${callbackQuery(state)}`);
      });
      try {
        return { creds: (await interactiveLogin(callbacks)) as KiroCredentials, exchange };
      } finally {
        vi.unstubAllGlobals();
      }
    }

    async function memoryIdpFor(creds: KiroCredentials) {
      const { createKiroMemoryClient } = await import("../src/memory.js");
      const sent: Array<Record<string, string>> = [];
      const client = createKiroMemoryClient({
        getCredential: () => creds,
        fetch: (async (_url: string, init?: RequestInit) => {
          sent.push(init?.headers as Record<string, string>);
          return new Response(null, { status: 200, headers: { "smithy-protocol": "rpc-v2-cbor" } });
        }) as typeof fetch,
      });
      await client.delete("x").catch(() => undefined);
      return sent[0]?.["X-Kiro-Idp"];
    }

    it.each([
      ["google", "Google"],
      ["github", "Github"],
    ])("records a %s sign-in and authenticates memory as %s", async (option, idp) => {
      const { creds, exchange } = await webLogin((state) => `state=${state}&code=c0de&login_option=${option}`);

      expect(creds).toMatchObject({ authMethod: "desktop", socialProvider: option, access: "portal-at" });
      // The token was exchanged for that provider: login_option rides inside redirect_uri.
      const body = JSON.parse((exchange.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
      expect(body.redirect_uri).toContain(`login_option=${option}`);
      expect(await memoryIdpFor(creds)).toBe(idp);
    });

    it("records no provider for a callback that names none, so memory refuses rather than guesses", async () => {
      const { creds } = await webLogin((state) => `state=${state}&code=c0de`);

      expect(creds.authMethod).toBe("desktop");
      expect(creds).not.toHaveProperty("socialProvider");
      expect(await memoryIdpFor(creds)).toBeUndefined();
    });

    it("ignores a login_option that is not a social provider", async () => {
      const { creds } = await webLogin((state) => `state=${state}&code=c0de&login_option=builderid`);

      expect(creds).not.toHaveProperty("socialProvider");
    });
  });
});
