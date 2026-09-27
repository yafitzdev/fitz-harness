import { describe, expect, it } from "vitest";
import { ArtifactRepository } from "./artifact-repository.js";
import { MemoryBlobStore } from "./blob-store.js";
import { SqliteSessionQueryService } from "./sqlite-session-query.js";
import { SqliteStore } from "./sqlite-store.js";

describe("SqliteSessionQueryService", () => {
  it("projects legacy startup events into their original run position", async () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    store.createSession({ id: "legacy-startup", title: "Legacy", status: "active", createdAt: now, updatedAt: now });
    store.createAgentRun({ id: "legacy-run", sessionId: "legacy-startup", routeId: "default", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 }, { model: "default", sessionId: "legacy-startup", messages: [{ role: "user", content: "load" }] });
    store.appendTranscriptEntry({ id: "legacy-user", sessionId: "legacy-startup", kind: "message", role: "user", content: { text: "load" }, createdAt: now });
    store.appendTranscriptEntry({ id: "legacy-reasoning", sessionId: "legacy-startup", kind: "reasoning", role: "assistant", content: { text: "working", runId: "legacy-run", eventSequence: 2 }, createdAt: now });
    store.appendAgentEvent({ protocolVersion: "1", runId: "legacy-run", sequence: 1, timestamp: now, type: "model.startup.updated", data: { requestId: "request-1", runId: "legacy-run", phase: "first-token", steps: [] } });
    store.appendAgentEvent({ protocolVersion: "1", runId: "legacy-run", sequence: 2, timestamp: now, type: "run.completed", data: {} });

    // Simulate a database from before startup entries were projected at write time.
    store.deleteTranscriptFrom("legacy-startup", 3);
    const result = await new SqliteSessionQueryService(store).query({ sessionId: "legacy-startup", section: "transcript" });
    expect(result?.transcript.map((entry) => entry.kind)).toEqual(["message", "startup", "reasoning"]);
    expect(result?.transcript[1]).toEqual(expect.objectContaining({
      id: "legacy-agent-run:legacy-run:startup",
      content: expect.objectContaining({
        runId: "legacy-run",
        eventSequence: 2,
        status: "completed",
        completedAt: now,
        startup: expect.objectContaining({ status: "completed", phase: "first-token" }),
      }),
    }));
    store.close();
  });

  it("normalizes an older persisted startup payload into the canonical lifecycle shape", async () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    store.createSession({ id: "old-startup", title: "Old", status: "active", createdAt: now, updatedAt: now });
    store.createAgentRun({ id: "old-run", sessionId: "old-startup", routeId: "default", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 }, { model: "default", sessionId: "old-startup", messages: [{ role: "user", content: "load" }] });
    store.appendTranscriptEntry({ id: "old-user", sessionId: "old-startup", kind: "message", role: "user", content: { text: "load" }, createdAt: now });
    store.appendTranscriptEntry({ id: "old-card", sessionId: "old-startup", kind: "startup", role: "system", content: { runId: "old-run", eventSequence: 1, status: "completed", phase: "first-token", steps: [] }, createdAt: now });
    store.appendTranscriptEntry({ id: "old-answer", sessionId: "old-startup", kind: "message", role: "assistant", content: { text: "done", runId: "old-run", eventSequence: 2 }, createdAt: now });
    store.appendAgentEvent({ protocolVersion: "1", runId: "old-run", sequence: 1, timestamp: now, type: "model.startup.updated", data: { requestId: "request-1", runId: "old-run", phase: "first-token", steps: [] } });
    store.appendAgentEvent({ protocolVersion: "1", runId: "old-run", sequence: 2, timestamp: now, type: "run.completed", data: {} });

    const result = await new SqliteSessionQueryService(store).query({ sessionId: "old-startup", section: "transcript" });
    const startup = result?.transcript.find((entry) => entry.kind === "startup");
    expect(startup?.id).toBe("old-card");
    expect(startup?.content).toEqual(expect.objectContaining({
      version: 1, runId: "old-run", status: "completed", completedAt: now,
      startup: expect.objectContaining({ status: "completed", phase: "first-token" }),
    }));
    store.close();
  });

  it("uses one bounded contract for transcript pages, forensic sections, ownership, and artifacts", async () => {
    const store = SqliteStore.memory();
    const artifacts = new ArtifactRepository(store, new MemoryBlobStore());
    const now = new Date(0).toISOString();
    store.createSession({ id: "query-session", title: "Query", status: "active", ownerUserId: "owner", createdAt: now, updatedAt: now });
    store.appendTranscriptEntry({ id: "user", sessionId: "query-session", kind: "message", role: "user", content: { text: "inspect" }, createdAt: now });
    store.appendTranscriptEntry({ id: "reasoning", sessionId: "query-session", kind: "reasoning", role: "assistant", content: { text: "checking" }, createdAt: now });
    store.appendTranscriptEntry({ id: "assistant", sessionId: "query-session", kind: "message", role: "assistant", content: { text: "done" }, createdAt: now });
    await artifacts.create({ id: "query-artifact", sessionId: "query-session", name: "answer.txt", mimeType: "text/plain", kind: "text", createdAt: now, metadata: {} }, Buffer.from("evidence"));

    const service = new SqliteSessionQueryService(store, { artifacts, maxLimit: 2 });
    const first = await service.query({ sessionId: "query-session", section: "transcript", before: Number.MAX_SAFE_INTEGER, limit: 2, ownerUserId: "owner" });
    expect(first?.transcript.map((entry) => entry.sequence)).toEqual([2, 3]);
    expect(first?.page).toMatchObject({ direction: "backward", hasMore: true, nextBefore: 2 });
    expect(first?.snapshot.messages.map((message) => message.text)).toEqual(["[reasoning] checking", "done"]);
    expect(first?.snapshot.projection).toMatchObject({ transcriptEntryCount: 3, messageCount: 2, reasoningCount: 1 });

    const overview = await service.query({ sessionId: "query-session", section: "overview", ownerUserId: "owner" });
    expect(overview?.snapshot.forensics?.transcript).toHaveLength(3);
    expect(overview?.snapshot.forensics?.artifacts[0]?.contentBase64).toBeUndefined();

    const all = await service.query({ sessionId: "query-session", section: "all", includeArtifactContent: true, ownerUserId: "owner" });
    expect(all?.snapshot.forensics?.artifacts[0]?.contentBase64).toBe(Buffer.from("evidence").toString("base64"));
    expect(await service.query({ sessionId: "query-session", ownerUserId: "other" })).toBeUndefined();
    await expect(service.query({ sessionId: "query-session", after: 1, before: 3 })).rejects.toThrow(/cannot be combined/);
    store.close();
  });
});

it("paginates media and resolved approvals with messages and derives files beyond the visible page", async () => {
  const store = SqliteStore.memory(); const now = new Date(0).toISOString();
  try {
    store.createSession({ id: "unified", title: "Unified", status: "active", createdAt: now, updatedAt: now });
    store.appendTranscriptEntry({ id: "write", sessionId: "unified", kind: "tool-call", content: { toolCallId: "w", toolName: "write", input: { path: "old.txt" } }, createdAt: now });
    store.appendTranscriptEntry({ id: "written", sessionId: "unified", kind: "tool-result", content: { toolCallId: "w", toolName: "write", isError: false }, createdAt: now });
    for (let index = 0; index < 110; index++) store.createMediaJob({ id: `m${index}`, sessionId: "unified", routeId: "image", modality: "image", params: { prompt: "p" }, status: "completed", enqueuedAt: now });
    store.createToolApproval({ id: "a", sessionId: "unified", toolCallId: "c", toolName: "exec", status: "pending", request: {}, requestedAt: now });
    store.resolveToolApproval("a", "denied");
    const query = new SqliteSessionQueryService(store);
    const last = (await query.query({ sessionId: "unified", limit: 10 }))!;
    expect(last.transcript.at(-1)).toMatchObject({ kind: "approval", content: { approval: { status: "denied" } } });
    expect(last.snapshot.generatedFiles).toEqual([{ path: "old.txt", action: "created", createdAt: now }]);
    const ids = new Set(last.transcript.map(entry => entry.id));
    let page = last;
    while (page.page.hasMore) { page = (await query.query({ sessionId: "unified", before: page.page.nextBefore, limit: 10 }))!; for (const entry of page.transcript) { expect(ids.has(entry.id)).toBe(false); ids.add(entry.id); } }
    expect(ids.size).toBe(113);
    expect(ids.has("media-job:m0")).toBe(true);
    store.deleteTranscriptFrom("unified", 1);
    expect((await query.query({ sessionId: "unified" }))?.transcript).toEqual([]);
    expect(store.generatedFiles("unified")).toEqual([]);
  } finally { store.close(); }
});

it("recovers a saved send until its client identity is durably admitted", async () => {
  const store = SqliteStore.memory(); const now = new Date(0).toISOString();
  try {
    store.createSession({ id: "send", title: "Send", status: "active", createdAt: now, updatedAt: now });
    const request = { model: "default", sessionId: "send", clientRequestId: "send-key", persistedMessageId: "prompt", messages: [{ role: "user" as const, content: "hello" }] };
    store.appendTranscriptEntry({ id: "prompt", sessionId: "send", kind: "message", role: "user", content: { text: "hello", runRequest: request }, createdAt: now });
    expect(store.pendingSubmission("send")).toEqual(request);
    expect(() => store.withImmediateTransaction(() => { store.createAgentRun({ id: "rolled-back", sessionId: "send", routeId: "default", status: "queued", lastSequence: 0, createdAt: now, updatedAt: now }, request); throw new Error("crash"); })).toThrow();
    expect(store.pendingSubmission("send")).toEqual(request);
    store.createAgentRun({ id: "accepted", sessionId: "send", routeId: "default", status: "queued", lastSequence: 0, createdAt: now, updatedAt: now }, request);
    expect(store.pendingSubmission("send")).toBeUndefined();
    expect((await new SqliteSessionQueryService(store).query({ sessionId: "send" }))?.snapshot.pendingSubmission).toBeUndefined();
  } finally { store.close(); }
});
