import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { DesktopBridge } from "./preload.js";

const script = readFileSync(new URL("./renderer/web-bridge.js", import.meta.url), "utf8");

function installBridge(fetchMock: typeof fetch, options: { origin?: string; hash?: string } = {}): DesktopBridge {
  const storage = new Map<string, string>();
  const window = {
    location: { origin: options.origin ?? "http://127.0.0.1:8787", hash: options.hash ?? "", pathname: "/renderer/index.html", search: "" },
    history: { replaceState: vi.fn() },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    fitz: undefined as DesktopBridge | undefined,
  };
  runInNewContext(script, {
    window,
    document: { documentElement: { classList: { add: () => undefined } } },
    fetch: fetchMock,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Uint8Array,
    TextDecoder,
    Blob,
    btoa,
    atob,
    crypto,
    setTimeout,
    queueMicrotask,
  });
  if (!window.fitz) throw new Error("Web bridge was not installed");
  return window.fitz;
}

describe("web bridge", () => {
  it("keeps binary artifact bytes intact and sends browser-compatible uploads", async () => {
    const bytes = Uint8Array.from([0, 255, 128, 10, 0]);
    let uploadHeaders: Record<string, string> | undefined;
    const fetchMock = vi.fn(async (input: URL, init: RequestInit) => {
      const path = input.pathname;
      if (path === "/api/v1/me") return new Response(JSON.stringify({ data: { authMode: "disabled" } }));
      if (path === "/api/v1/artifacts/artifact-1/content") return new Response(bytes);
      if (path === "/api/v1/sessions/session-1/artifacts/content") {
        uploadHeaders = init.headers as Record<string, string>;
        return new Response(JSON.stringify({ data: { id: "uploaded" } }), { status: 201 });
      }
      throw new Error(`Unexpected path ${path}`);
    }) as unknown as typeof fetch;
    const bridge = installBridge(fetchMock);
    const result = await bridge.request({ path: "/api/v1/artifacts/artifact-1/content", responseType: "base64" });
    expect(result.body).toBe(Buffer.from(bytes).toString("base64"));
    const uploaded = await bridge.uploadArtifact({ sessionId: "session-1", file: new File([bytes], "sample.png", { type: "image/png" }) });
    expect(uploaded.status).toBe(201);
    expect(uploadHeaders).not.toHaveProperty("content-length");
    expect(uploadHeaders).toMatchObject({ "content-type": "application/x-fitz-artifact" });
  });

  it("pairs with an existing local administrator and retries with the renewed token", async () => {
    let pairingCount = 0;
    const credentials: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (input: URL, init: RequestInit) => {
      const path = input.pathname;
      if (path === "/api/v1/me") return new Response("unauthorized", { status: 401 });
      if (path === "/api/v1/pairing/bootstrap") return new Response("already initialized", { status: 409 });
      if (path === "/api/v1/pairing/local-browser") {
        pairingCount += 1;
        return new Response(JSON.stringify({ data: { token: `token-${pairingCount}` } }), { status: 201 });
      }
      if (path === "/api/v1/projects") {
        const authorization = (init.headers as Record<string, string>).authorization;
        credentials.push(authorization);
        return authorization === "Bearer token-2"
          ? new Response(JSON.stringify({ data: [] }))
          : new Response("unauthorized", { status: 401 });
      }
      throw new Error(`Unexpected path ${path}`);
    }) as unknown as typeof fetch;
    const bridge = installBridge(fetchMock);
    const result = await bridge.request({ path: "/api/v1/projects" });
    expect(result.status).toBe(200);
    expect(credentials).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("aborts its network event stream when a subscription is removed", async () => {
    let streamSignal: AbortSignal | undefined;
    const fetchMock = vi.fn((input: URL, init: RequestInit) => {
      if (input.pathname === "/api/v1/me") return Promise.resolve(new Response(JSON.stringify({ data: { authMode: "disabled" } })));
      if (input.pathname.endsWith("/events")) {
        streamSignal = init.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          streamSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      throw new Error(`Unexpected path ${input.pathname}`);
    }) as unknown as typeof fetch;
    const bridge = installBridge(fetchMock);
    const listener = vi.fn();
    const unsubscribe = bridge.subscribeAgentEvents({ runId: "run-1", after: 0 }, listener);
    await vi.waitFor(() => expect(streamSignal).toBeDefined());
    unsubscribe();
    expect(streamSignal?.aborted).toBe(true);
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });

  it("redeems a fragment invite before any API call and uses the invited device", async () => {
    const requested: string[] = [];
    const fetchMock = vi.fn(async (input: URL, init: RequestInit) => {
      requested.push(input.pathname);
      if (input.pathname === "/api/v1/pairing/web-invite") {
        expect(JSON.parse(String(init.body))).toEqual({ code: "one-use-code" });
        return new Response(JSON.stringify({ data: { token: "friend-token" } }), { status: 201 });
      }
      if (input.pathname === "/api/v1/chats") {
        expect((init.headers as Record<string, string>).authorization).toBe("Bearer friend-token");
        return new Response(JSON.stringify({ data: [] }));
      }
      throw new Error(`Unexpected path ${input.pathname}`);
    }) as unknown as typeof fetch;
    const bridge = installBridge(fetchMock, { origin: "https://fitz.example.test", hash: "#invite=one-use-code" });
    expect((await bridge.request({ path: "/api/v1/chats" })).status).toBe(200);
    expect(requested).toEqual(["/api/v1/pairing/web-invite", "/api/v1/chats"]);
  });

  it("never attempts administrator auto-pairing on a public origin", async () => {
    const fetchMock = vi.fn(async (input: URL) => {
      if (input.pathname === "/api/v1/me") return new Response("unauthorized", { status: 401 });
      throw new Error(`Unexpected public pairing request ${input.pathname}`);
    }) as unknown as typeof fetch;
    const bridge = installBridge(fetchMock, { origin: "https://fitz.example.test" });
    await expect(bridge.request({ path: "/api/v1/chats" })).rejects.toThrow("valid Fitz invite");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
