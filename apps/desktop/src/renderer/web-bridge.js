// Fitz Harness web bridge.
//
// The desktop renderer talks to the host exclusively through the `window.fitz`
// bridge. In Electron that bridge is injected by the preload script over IPC.
// In a plain browser this file implements the same interface over same-origin
// HTTP + SSE, so the identical renderer bundle can run as a web page served by
// the host. It self-disables when an Electron preload has already exposed
// `window.fitz`, so the same HTML works in both environments.
//
// This file is intentionally plain JavaScript (no build step): it is copied
// verbatim into dist/renderer/ and loaded as a classic script before the
// renderer module.

function installWebBridge() {
  if (typeof window === "undefined" || window.fitz) return;
  document.documentElement.classList.add("web-app");

  const TOKEN_STORAGE_KEY = "fitz.deviceToken";
  const CONNECTIONS_STORAGE_KEY = "fitz.consumerConnections";
  const origin = window.location.origin;

  // ---------------------------------------------------------------------------
  // Device credential (mirrors the Electron main-process pairing flow).
  // ---------------------------------------------------------------------------

  function loadToken() {
    try { return window.localStorage.getItem(TOKEN_STORAGE_KEY) || undefined; } catch { return undefined; }
  }
  function persistToken(token) {
    try { window.localStorage.setItem(TOKEN_STORAGE_KEY, token); } catch { /* private mode */ }
  }
  function clearToken() {
    try { window.localStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* ignore */ }
  }

  let bootstrapPromise;
  /** Ensure a device token exists, pairing on first run when the host requires
   * authentication. Resolves to the token (or undefined when auth is disabled). */
  function ensureToken() {
    if (bootstrapPromise) return bootstrapPromise;
    bootstrapPromise = (async () => {
      const inviteCode = new URLSearchParams((window.location.hash ?? "").replace(/^#/, "")).get("invite");
      if (inviteCode) {
        const invited = await rawFetch("/api/v1/pairing/web-invite", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: inviteCode }),
        });
        if (invited.status !== 201) throw new Error(`Fitz invite failed: ${await safeBody(invited)}`);
        const token = JSON.parse(await invited.text())?.data?.token;
        if (typeof token !== "string" || !token) throw new Error("Fitz invite returned no device token");
        persistToken(token);
        window.history?.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
        return token;
      }
      const existing = loadToken();
      if (existing) return existing;
      const identity = await rawFetch("/api/v1/me", { method: "GET" });
      if (identity.status === 200) return undefined; // auth disabled
      if (identity.status !== 401) return undefined;
      if (!["127.0.0.1", "localhost", "::1"].includes(new URL(origin).hostname)) {
        throw new Error("Open a valid Fitz invite link to use this web page");
      }
      let response = await rawFetch("/api/v1/pairing/bootstrap", { method: "POST" });
      if (response.status === 409) {
        response = await rawFetch("/api/v1/pairing/local-browser", {
          method: "POST",
        });
      }
      if (response.status !== 201) {
        const detail = await safeBody(response);
        throw new Error(`Fitz pairing failed (${response.status}): ${detail}`);
      }
      const parsed = JSON.parse(await response.text());
      const token = parsed?.data?.token;
      if (typeof token !== "string" || !token) throw new Error("Fitz pairing returned no token");
      persistToken(token);
      return token;
    })().catch((error) => { bootstrapPromise = undefined; throw error; });
    return bootstrapPromise;
  }

  // ---------------------------------------------------------------------------
  // HTTP core.
  // ---------------------------------------------------------------------------

  const ALLOWED_PREFIXES = ["/v1/", "/api/v1/"];
  function validateRequestPath(value) {
    if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) {
      throw new Error("Desktop bridge request path is not allowed");
    }
    if (value === "/health" || ALLOWED_PREFIXES.some((prefix) => value.startsWith(prefix))) return value;
    throw new Error("Desktop bridge request path is not allowed");
  }

  function deadlineFor(path, responseType) {
    if (responseType === "base64") return 120_000;
    if (/^\/api\/v1\/management\/recipes\/[^/]+\/(?:test|media-test)(?:\?|$)/.test(path)) return 10 * 60_000;
    if (/^\/(?:health|api\/v1\/me)(?:\?|$)/.test(path)) return 5_000;
    return 30_000;
  }

  function rawFetch(path, { method = "GET", body, headers = {}, timeoutMs = 30_000, signal } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs);
    return fetch(new URL(path, origin), {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  async function safeBody(response) {
    try {
      const text = await response.text();
      try {
        const error = JSON.parse(text)?.error;
        return typeof error === "string" ? error : typeof error?.message === "string" ? error.message : text.slice(0, 300);
      } catch { return text.slice(0, 300); }
    } catch { return "unknown error"; }
  }

  /** Perform an authenticated host request, retrying once after re-pairing on
   * a 401. Returns the same `{ status, body }` shape the IPC bridge returns. */
  async function hostRequest(path, { method = "GET", body, responseType = "text", timeoutMs } = {}) {
    const safePath = validateRequestPath(path);
    let token = await ensureToken();
    const attempt = () => {
      const headers = { accept: responseType === "base64" ? "*/*" : "application/json" };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (token) headers.authorization = `Bearer ${token}`;
      return rawFetch(safePath, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        timeoutMs: timeoutMs ?? deadlineFor(safePath, responseType),
      });
    };
    let response = await attempt();
    if (response.status === 401) {
      clearToken();
      bootstrapPromise = undefined;
      const retryToken = await ensureToken();
      if (retryToken !== token) {
        token = retryToken;
        response = await attempt();
      }
    }
    return {
      status: response.status,
      body: responseType === "base64"
        ? base64FromBytes(new Uint8Array(await response.arrayBuffer()))
        : await response.text(),
    };
  }

  function base64FromBytes(bytes) {
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }

  // ---------------------------------------------------------------------------
  // Agent event stream (SSE over fetch so the Authorization header is sent).
  // ---------------------------------------------------------------------------

  function subscribeAgentEvents(input, listener) {
    const controller = new AbortController();
    let finished = false;
    let active = true;
    const emit = (message) => { if (active) listener(message); };
    const finish = (message) => { if (!finished) { finished = true; emit(message); } };

    (async () => {
      try {
        const token = await ensureToken();
        const response = await rawFetch(
          `/api/v1/agent/runs/${encodeURIComponent(input.runId)}/events?after=${input.after}&stream=true`,
          {
            method: "GET",
            headers: {
              accept: "text/event-stream",
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            timeoutMs: 24 * 60 * 60_000,
            signal: controller.signal,
          },
        );
        if (!response.ok) throw new Error(await safeBody(response));
        if (!response.body) throw new Error("The Fitz host returned an empty agent event stream");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = extractCompleteEvents(buffer);
          buffer = parsed.remainder;
          for (const block of parsed.blocks) {
            // Comment-only blocks (": keep-alive") are heartbeats, not events.
            if (!/^data:/m.test(block)) continue;
            const event = parseAgentEvent(block);
            emit({ type: "event", event });
            if (isTerminalAgentEvent(event.type)) { finish({ type: "end" }); controller.abort(); return; }
          }
        }
        buffer += decoder.decode();
        if (buffer.trim() && /^data:/m.test(buffer)) {
          const event = parseAgentEvent(buffer);
          emit({ type: "event", event });
        }
        finish({ type: "end" });
      } catch (error) {
        if (controller.signal.aborted) { finish({ type: "end" }); return; }
        finish({ type: "error", error: error instanceof Error ? error.message : String(error) });
      }
    })();

    return () => { active = false; controller.abort(); };
  }

  function extractCompleteEvents(value) {
    const blocks = [];
    let remainder = value;
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(remainder);
      if (!boundary || boundary.index === undefined) return { blocks, remainder };
      blocks.push(remainder.slice(0, boundary.index));
      remainder = remainder.slice(boundary.index + boundary[0].length);
    }
  }

  function parseAgentEvent(block) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) throw new Error("The host sent an agent event without data");
    const value = JSON.parse(data);
    if (typeof value !== "object" || value === null || !Number.isSafeInteger(value.sequence) || typeof value.type !== "string") {
      throw new Error("The host sent an invalid agent event");
    }
    return value;
  }

  // Must mirror the host's isTerminalAgentEvent (agent-routes.ts): the SSE feed
  // ends after one of these, so the bridge reports the stream as complete.
  const TERMINAL_AGENT_EVENTS = new Set(["run.completed", "run.failed", "run.cancelled", "run.interrupted"]);
  function isTerminalAgentEvent(type) {
    return TERMINAL_AGENT_EVENTS.has(type);
  }

  // ---------------------------------------------------------------------------
  // Downloads.
  // ---------------------------------------------------------------------------

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function base64ToBlob(base64, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new Blob([bytes], { type: mimeType || "application/octet-stream" });
  }

  // ---------------------------------------------------------------------------
  // Consumer connections (stored in localStorage; validated against the host).
  // ---------------------------------------------------------------------------

  function loadConnections() {
    try {
      const raw = window.localStorage.getItem(CONNECTIONS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  function persistConnections(connections) {
    try { window.localStorage.setItem(CONNECTIONS_STORAGE_KEY, JSON.stringify(connections)); } catch { /* ignore */ }
  }

  function publicConnection(connection) {
    const { apiKey: _apiKey, ...publicFields } = connection;
    return { ...publicFields, hasCredential: Boolean(connection.apiKey) || connection.hasCredential === true };
  }

  // ---------------------------------------------------------------------------
  // Bridge.
  // ---------------------------------------------------------------------------

  const unavailable = (name) => () => Promise.reject(new Error(`${name} is not available in the web interface`));

  const bridge = {
    request: (input) => hostRequest(String(input?.path ?? ""), {
      method: typeof input?.method === "string" ? input.method : "GET",
      ...(input?.body !== undefined ? { body: input.body } : {}),
      responseType: input?.responseType === "base64" ? "base64" : "text",
    }),

    uploadArtifact: async ({ sessionId, file }) => {
      const token = await ensureToken();
      const response = await rawFetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/artifacts/content`, {
        method: "POST",
        headers: {
          "content-type": "application/x-fitz-artifact",
          "x-fitz-artifact-name": encodeURIComponent(file.name),
          "x-fitz-artifact-mime": file.type || "application/octet-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: file,
        timeoutMs: 120_000,
      });
      return { status: response.status, body: await response.text() };
    },

    saveArtifact: async ({ artifactId, name }) => {
      const result = await hostRequest(`/api/v1/artifacts/${encodeURIComponent(artifactId)}/content`, { responseType: "base64" });
      if (result.status < 200 || result.status >= 300) throw new Error("The artifact could not be downloaded");
      const fileName = (name ?? "media").split(/[\\/]/).pop() || "media";
      downloadBlob(base64ToBlob(result.body), fileName);
      return fileName;
    },

    subscribeAgentEvents,

    retryLocalHost: async () => {
      try { return (await rawFetch("/health", { timeoutMs: 5_000, headers: loadToken() ? { authorization: `Bearer ${loadToken()}` } : {} })).ok; }
      catch { return false; }
    },
    rendererReady: () => undefined,
    onHostReady: (listener) => {
      let wasUnavailable = true;
      let checking = false;
      const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const token = loadToken();
          const ready = (await rawFetch("/health", { timeoutMs: 2_000, headers: token ? { authorization: `Bearer ${token}` } : {} })).ok;
          if (ready && wasUnavailable) listener();
          wasUnavailable = !ready;
        } catch { wasUnavailable = true; }
        finally { checking = false; }
      }, 3_000);
      return () => clearInterval(timer);
    },

    listConsumerConnections: async () => {
      const response = await hostRequest("/api/v1/connections");
      if (response.status >= 400) throw new Error(response.body);
      const data = JSON.parse(response.body)?.data;
      return Array.isArray(data) ? data.map(publicConnection) : [];
    },
    saveConsumerConnection: async (input) => {
      const existing = typeof input?.id === "string" ? loadConnections().find((item) => item.id === input.id) : undefined;
      const id = existing?.id ?? crypto.randomUUID();
      const displayName = String(input?.displayName ?? "").slice(0, 100);
      if (!displayName) throw new Error("Connection name is required");
      const template = input?.template ?? existing?.template ?? "openai-compatible";
      const executionClass = input?.executionClass ?? existing?.executionClass ?? "metered_cloud";
      const baseUrl = template === "fal" || template === "replicate" ? (input?.baseUrl ?? "") : String(input?.baseUrl ?? existing?.baseUrl ?? "");
      const authType = input?.authType === "none" ? "none" : "bearer";
      const enteredKey = typeof input?.apiKey === "string" && input.apiKey.trim() ? input.apiKey.trim() : undefined;
      const apiKey = authType === "bearer" ? enteredKey ?? existing?.apiKey : undefined;
      if (authType === "bearer" && !apiKey) throw new Error("API key is required");
      const modelIds = Array.isArray(input?.modelIds) ? input.modelIds.map(String) : [];
      const result = await hostRequest(`/api/v1/connections/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: {
          displayName,
          template,
          ...(baseUrl ? { baseUrl } : {}),
          authType,
          executionClass,
          ...(apiKey ? { apiKey } : {}),
          ...(modelIds.length ? { modelIds } : {}),
        },
      });
      if (result.status >= 400) throw new Error(result.body);
      const parsed = JSON.parse(result.body);
      const data = parsed?.data ?? {};
      const connection = {
        id, displayName, baseUrl, authType, template, executionClass,
        accessClass: typeof data.accessClass === "string" ? data.accessClass : (executionClass === "self_hosted" ? "same_device" : "trusted_remote"),
        ...(apiKey ? { apiKey } : {}),
        models: Array.isArray(data.models) ? data.models : [],
        mediaModels: Array.isArray(data.mediaModels) ? data.mediaModels : [],
        updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : new Date().toISOString(),
      };
      persistConnections([...loadConnections().filter((item) => item.id !== id), connection]);
      return publicConnection(connection);
    },
    removeConsumerConnection: async (id) => {
      const result = await hostRequest(`/api/v1/connections/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (result.status >= 400 && result.status !== 404) throw new Error(result.body);
      persistConnections(loadConnections().filter((item) => item.id !== id));
    },
    syncConsumerConnections: async () => {
      const results = [];
      const updated = [];
      for (const connection of loadConnections()) {
        try {
          const baseUrl = connection.template === "fal" || connection.template === "replicate" ? undefined : connection.baseUrl;
          const result = await hostRequest(`/api/v1/connections/${encodeURIComponent(connection.id)}`, {
            method: "PUT",
            body: {
              displayName: connection.displayName,
              template: connection.template,
              ...(baseUrl ? { baseUrl } : {}),
              authType: connection.authType,
              executionClass: connection.executionClass ?? "metered_cloud",
              ...(connection.apiKey ? { apiKey: connection.apiKey } : {}),
              ...(connection.mediaModels?.length ? { modelIds: [...new Set(connection.mediaModels.map((model) => model.id))] } : {}),
            },
          });
          if (result.status >= 400) throw new Error(result.body);
          const data = JSON.parse(result.body)?.data ?? {};
          updated.push({
            ...connection,
            models: Array.isArray(data.models) ? data.models : connection.models,
            mediaModels: Array.isArray(data.mediaModels) ? data.mediaModels : connection.mediaModels,
            updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : connection.updatedAt,
          });
          results.push({ id: connection.id, connected: true });
        } catch (error) {
          updated.push(connection);
          results.push({ id: connection.id, connected: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      persistConnections(updated);
      return results;
    },

    chooseFolder: async () => window.prompt("Enter an absolute folder path on this computer")?.trim() || undefined,
    openPath: unavailable("Opening local paths"),
    previewResource: unavailable("Resource preview"),
    listWorkspaceReferences: async () => [],
    copyText: async (value) => {
      if (typeof value !== "string") throw new Error("Clipboard text must be a string");
      await navigator.clipboard.writeText(value);
    },
    saveDiagnostics: async (content) => {
      if (typeof content !== "string") throw new Error("Diagnostic export must be a string");
      const stamp = new Date().toISOString().replaceAll(":", "-").replace(".000Z", "Z");
      const name = `fitz-diagnostics-${stamp}.json`;
      downloadBlob(new Blob([content], { type: "application/json" }), name);
      return name;
    },
    openExternal: async (url) => {
      if (typeof url !== "string") throw new Error("External URL must be a string");
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("External URL is not allowed");
      window.open(parsed.toString(), "_blank", "noopener,noreferrer");
    },

    // In-app browser: not available in the web interface.
    openBrowser: unavailable("The in-app browser"),
    browserAgentContext: async () => undefined,
    setBrowserBounds: async () => undefined,
    browserAction: async () => undefined,
    onBrowserState: () => () => undefined,

    // Git operations require a local checkout; unavailable in the browser.
    gitBranches: unavailable("Git operations"),
    checkoutBranch: unavailable("Git operations"),
    createBranch: unavailable("Git operations"),
    createWorktree: unavailable("Git operations"),

    // Window chrome and auto-update are Electron-only.
    windowAction: async () => undefined,
    editCommand: async () => undefined,
    updateStatus: async () => ({ state: "development" }),
    checkForUpdates: async () => undefined,
    installUpdate: async () => undefined,
    onUpdateStatus: () => () => undefined,
    onNavigationCommand: () => () => undefined,
  };

  window.fitz = Object.freeze(bridge);
}

installWebBridge();
