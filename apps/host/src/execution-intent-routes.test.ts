import { describe, expect, it } from "vitest";
import { FakeEngineAdapter } from "@fitz/inference-core/testing";
import { createHost } from "./create-app.js";

describe("execution intent HTTP control plane", () => {
  it("declares, observes, updates, and releases an intent", async () => {
    const runtime = createHost({ fakeAdapter: new FakeEngineAdapter() });
    try {
      const declared = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/intents",
        payload: {
          id: "desktop-intent-1",
          type: "chat.generate",
          payload: { routeId: "default" },
          source: "composer",
          priority: "background",
        },
      });
      expect(declared.statusCode, declared.body).toBe(202);
      expect(declared.json().data).toEqual(expect.objectContaining({ id: "desktop-intent-1", status: expect.any(String) }));

      const listed = await runtime.app.inject({ method: "GET", url: "/api/v1/intents" });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().data).toEqual(expect.arrayContaining([expect.objectContaining({ id: "desktop-intent-1" })]));

      const updated = await runtime.app.inject({
        method: "PATCH",
        url: "/api/v1/intents/desktop-intent-1",
        payload: { type: "chat.generate", payload: { routeId: "default" }, ttlMs: 10_000 },
      });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().data).toEqual(expect.objectContaining({ id: "desktop-intent-1", status: expect.any(String) }));

      const released = await runtime.app.inject({ method: "DELETE", url: "/api/v1/intents/desktop-intent-1" });
      expect(released.statusCode).toBe(204);
      expect((await runtime.app.inject({ method: "GET", url: "/api/v1/intents/desktop-intent-1" })).statusCode).toBe(200);
      expect((await runtime.app.inject({ method: "GET", url: "/api/v1/intents/desktop-intent-1" })).json().data.status).toBe("cancelled");
    } finally {
      await runtime.app.close();
    }
  });

  it("rejects an unknown route before preparing a local resource", async () => {
    const runtime = createHost({ fakeAdapter: new FakeEngineAdapter() });
    try {
      const response = await runtime.app.inject({
        method: "POST",
        url: "/api/v1/intents",
        payload: { id: "bad-route", type: "chat.generate", payload: { routeId: "missing" } },
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await runtime.app.close();
    }
  });
});
