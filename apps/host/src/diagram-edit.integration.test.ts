import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createHost } from "./create-app.js";

describe("Saved diagram edits", () => {
  it("persists source and revisions, rebuilds content blocks, and rejects foreign or streaming messages", async () => {
    const runtime = createHost({ resourceMonitor: { snapshot: async () => ({ capturedAt: new Date().toISOString(), totalRamMiB: 64_000, freeRamMiB: 48_000, totalVramMiB: 48_000, usedVramMiB: 0, freeVramMiB: 48_000, gpuTelemetryAvailable: true }) } });
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    const text = "```mermaid\nmetrics\nCount | 2\n```\n\nSurrounding prose";
    try {
      runtime.store.createSession({ id: sessionId, title: "Drawing edits", status: "active", createdAt: now, updatedAt: now });
      const entry = runtime.store.appendTranscriptEntry({ id: randomUUID(), sessionId, kind: "message", role: "assistant", content: { text, runId: "drawing-run", streaming: false }, createdAt: now });
      const payload = { runId: "drawing-run", blockId: "diagram:0", from: "metrics\nCount | 2", to: "metrics\nCount | 3" };
      const saved = await runtime.app.inject({ method: "PATCH", url: `/api/v1/sessions/${sessionId}/diagrams`, payload });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().data.id).toBe(entry.id);
      const replay = await runtime.app.inject({ method: "GET", url: `/api/v1/sessions/${sessionId}/transcript` });
      const content = replay.json().data[0].content;
      expect(content.text).toBe(text.replace("Count | 2", "Count | 3"));
      expect(content.diagramOriginalText).toBe(text);
      expect(content.diagramRevisions).toEqual([expect.objectContaining({ from: payload.from, to: payload.to })]);
      expect(content.document.blocks[0]).toMatchObject({ type: "diagram", format: "mermaid" });
      const stale = await runtime.app.inject({ method: "PATCH", url: `/api/v1/sessions/${sessionId}/diagrams`, payload });
      expect(stale.statusCode).toBe(400);

      const otherSessionId = randomUUID();
      runtime.store.createSession({ id: otherSessionId, title: "Other chat", status: "active", createdAt: now, updatedAt: now });
      const foreign = await runtime.app.inject({ method: "PATCH", url: `/api/v1/sessions/${otherSessionId}/diagrams`, payload: { ...payload, messageId: entry.id } });
      expect(foreign.statusCode).toBe(404);
      runtime.store.upsertTranscriptEntry({ ...entry, content: { text, runId: "drawing-run", streaming: true } });
      const streaming = await runtime.app.inject({ method: "PATCH", url: `/api/v1/sessions/${sessionId}/diagrams`, payload: { ...payload, messageId: entry.id } });
      expect(streaming.statusCode).toBe(409);
    } finally { await runtime.app.close(); }
  });
});
