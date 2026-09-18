import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserTool } from "./browser-tool.js";

const context = {
  endpoint: "http://127.0.0.1:43123/browser",
  token: "a".repeat(64),
  url: "https://example.com/",
  title: "Example",
};

afterEach(() => vi.unstubAllGlobals());

describe("browser tool", () => {
  it("fetches a text snapshot through the scoped desktop capability", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      url: context.url, title: context.title, text: "Hello", elements: ["button: Continue"], capturedAt: "2026-09-19T00:00:00.000Z",
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetch);

    const result = await createBrowserTool(context).execute("call-1", { action: "snapshot" }, undefined as never, undefined as never);

    expect(fetch).toHaveBeenCalledWith(`${context.endpoint}?action=snapshot`, expect.objectContaining({
      method: "POST", headers: { authorization: `Bearer ${context.token}` },
    }));
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("button: Continue") }]);
  });

  it("returns screenshot pixels only when explicitly requested", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      url: context.url, title: context.title, text: "Hello", elements: [], capturedAt: "now", imageDataUrl: "data:image/png;base64,AAAA",
    }), { status: 200 })));

    const result = await createBrowserTool(context).execute("call-2", { action: "screenshot" }, undefined as never, undefined as never);

    expect(result.content).toContainEqual({ type: "image", mimeType: "image/png", data: "AAAA" });
  });
});
