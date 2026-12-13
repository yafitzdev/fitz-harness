import { describe, expect, it } from "vitest";
import { ExecutionIntentClient } from "./execution-intent-client.js";

describe("ExecutionIntentClient", () => {
  it("gives a newer draft a separate intent while the review card retains its declaration", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const calls: string[] = [];
    const client = new ExecutionIntentClient({
      sessionId: () => "session",
      api: async (path, method = "GET") => { calls.push(`${method} ${path}`); if (calls.length === 1) await pending; return {}; },
    });
    const spec = { type: "media.generate", payload: { modality: "image", routeId: "image" } };
    const first = client.setForeground(spec);
    client.detach(first);
    const second = client.setForeground(spec);
    expect(second).not.toBe(first);
    let declared = false;
    const declaration = client.waitForDeclaration(first).then(() => { declared = true; });
    await Promise.resolve();
    expect(declared).toBe(false);
    finish();
    await declaration;
    await client.release(first);
    expect(client.activeId).toBe(second);
    expect(calls).not.toContain(`DELETE /api/v1/intents/${second}`);
  });

  it("declares a semantic foreground intent idempotently and releases it", async () => {
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const client = new ExecutionIntentClient({
      api: async (path, method = "GET", body) => { calls.push({ path, method, body }); return {}; },
      sessionId: () => "session-1",
    });

    const first = client.setForeground({ type: "media.generate", payload: { modality: "image", routeId: "image" } });
    const second = client.setForeground({ type: "media.generate", payload: { modality: "image", routeId: "image" } });
    expect(second).toBe(first);
    await client.waitForDeclaration(first);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.objectContaining({ path: "/api/v1/intents", method: "POST" }));

    client.setForeground(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.at(-1)).toEqual(expect.objectContaining({ path: `/api/v1/intents/${first}`, method: "DELETE" }));
  });

  it("does not prewarm chat for a bare media command", async () => {
    const calls: string[] = [];
    const client = new ExecutionIntentClient({ api: async (path) => { calls.push(path); return {}; }, sessionId: () => undefined });
    client.scheduleChat("/image", "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([]);
    client.scheduleChat("draft text", "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["/api/v1/intents"]);
  });

  it("serializes cancellation behind an in-flight declaration", async () => {
    let finishChat!: () => void;
    const chatPosted = new Promise<void>((resolve) => { finishChat = resolve; });
    const calls: string[] = [];
    const client = new ExecutionIntentClient({
      api: async (path, method = "GET") => {
        calls.push(`${method} ${path}`);
        if (path === "/api/v1/intents" && calls.length === 1) await chatPosted;
        return {};
      },
      sessionId: () => undefined,
    });
    client.scheduleChat("hello", "default");
    // scheduleChat intentionally has no return value; capture the first id
    // before switching semantic intent.
    const oldId = client.activeId;
    client.setForeground({ type: "media.generate", payload: { modality: "image", routeId: "image" } });
    expect(calls).toEqual(["POST /api/v1/intents", "POST /api/v1/intents"]);
    finishChat();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(oldId).toBeDefined();
    expect(calls.some((call) => call === `DELETE /api/v1/intents/${oldId}`)).toBe(true);
  });
});
