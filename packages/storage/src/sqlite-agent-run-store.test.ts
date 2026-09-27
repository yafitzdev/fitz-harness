import { describe, expect, it } from "vitest";
import { SqliteStore } from "./sqlite-store.js";

describe("SqliteStore agent-run persistence", () => {
  it.each(["completed", "cancelled"] as const)("does not revive an older interruption after a newer %s run", (status) => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    try {
      store.createSession({ id: "s", title: "Recovered chat", status: "active", createdAt: now, updatedAt: now });
      const request = { model: "default", sessionId: "s", messages: [{ role: "user" as const, content: "hello" }] };
      store.createAgentRun({ id: "old", routeId: "default", sessionId: "s", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 }, request);
      store.recoverInterruptedAgentRuns();
      expect(store.latestSessionAgentRun("s")?.id).toBe("old");
      // Equal creation timestamps must follow durable admission order, not UUID
      // order or the later timestamp stamped onto the old run during recovery.
      store.createAgentRun({ id: "new", routeId: "default", sessionId: "s", status, createdAt: now, updatedAt: now, lastSequence: 0 });
      store.recoverInterruptedAgentRuns();
      expect(store.latestSessionAgentRun("s")).toBeUndefined();
      expect(store.getAgentRun("old")).toMatchObject({ status: "interrupted", resumable: true });
    } finally { store.close(); }
  });

  it("recovers the newest failed attempt even when an older failure was updated later", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    try {
      store.createSession({ id: "s", title: "Retry", status: "active", createdAt: now, updatedAt: now });
      const request = { model: "default", sessionId: "s", messages: [{ role: "user" as const, content: "hello" }] };
      store.createAgentRun({ id: "old", routeId: "default", sessionId: "s", status: "failed", createdAt: now, updatedAt: new Date(2000).toISOString(), lastSequence: 0 }, request);
      store.createAgentRun({ id: "new", routeId: "default", sessionId: "s", status: "failed", createdAt: new Date(1000).toISOString(), updatedAt: new Date(1000).toISOString(), lastSequence: 0 }, request);
      store.recoverInterruptedAgentRuns();
      expect(store.latestSessionAgentRun("s")?.id).toBe("new");
    } finally { store.close(); }
  });

  it("keeps live work discoverable even when a newer run has finished", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    try {
      store.createSession({ id: "s", title: "Live chat", status: "active", createdAt: now, updatedAt: now });
      store.createAgentRun({ id: "live", routeId: "default", sessionId: "s", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 });
      store.createAgentRun({ id: "finished", routeId: "default", sessionId: "s", status: "completed", createdAt: new Date(1000).toISOString(), updatedAt: new Date(1000).toISOString(), lastSequence: 0 });
      expect(store.latestSessionAgentRun("s")?.id).toBe("live");
    } finally { store.close(); }
  });

  it("persists resumable runs and marks active runs interrupted on recovery", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    store.createProject({ id: "p", name: "P", createdAt: now, updatedAt: now });
    store.createSession({ id: "s", projectId: "p", title: "S", status: "active", createdAt: now, updatedAt: now });
    const request = { model: "fast", sessionId: "s", accessMode: "full" as const, messages: [{ role: "user" as const, content: "continue me" }] };
    store.createAgentRun({ id: "run-1", routeId: "fast", sessionId: "s", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 }, request);
    store.appendAgentEvent({ protocolVersion: "1", runId: "run-1", sequence: 1, timestamp: now, type: "run.created", data: {} });
    store.appendAgentEvent({ protocolVersion: "1", runId: "run-1", sequence: 2, timestamp: now, type: "reasoning.delta", data: { text: "durable thought", requestId: "request-1" } });
    store.appendAgentEvent({ protocolVersion: "1", runId: "run-1", sequence: 3, timestamp: now, type: "tool.started", data: { toolCallId: "call-1", toolName: "write", input: { path: "a.txt" }, requestId: "request-1" } });

    expect(store.recoverInterruptedAgentRuns()).toBe(1);
    expect(store.getAgentRun("run-1")).toEqual(expect.objectContaining({
      status: "interrupted",
      resumable: true,
      checkpoint: expect.objectContaining({ resumeSafety: "review-required", sequence: 4 }),
    }));
    expect(store.getAgentRunRequest("run-1")).toEqual(request);
    expect(store.latestSessionAgentRun("s")?.id).toBe("run-1");
    expect(store.agentEventsAfter("run-1", 0).at(-1)?.type).toBe("run.interrupted");
    expect(store.transcriptAfter("s", 0)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "reasoning", content: expect.objectContaining({ text: "durable thought", eventSequence: 2, requestId: "request-1" }) }),
      expect.objectContaining({ kind: "tool-call", content: expect.objectContaining({ toolCallId: "call-1", eventSequence: 3, requestId: "request-1" }) }),
    ]));
    expect(store.getSessionProjection("s")).toMatchObject({ sourceRevision: 8, transcriptEntryCount: 4, reasoningCount: 1, toolCallCount: 1 });
    expect(store.claimAgentRunResume("run-1")).toBe(true);
    expect(store.claimAgentRunResume("run-1")).toBe(false);
    store.createAgentRun({ id: "run-2", routeId: "fast", sessionId: "s", status: "queued", createdAt: now, updatedAt: now, lastSequence: 0 }, request, "run-1");
    expect(store.agentRunResumedFrom("run-1")?.id).toBe("run-2");
    store.close();
  });

  it("repairs a run that crashed after the durable assistant completion boundary", () => {
    const store = SqliteStore.memory();
    const startedAt = new Date(0).toISOString();
    const completedAt = new Date(1000).toISOString();
    try {
      store.createSession({ id: "completed-session", title: "Completed reply", status: "active", createdAt: startedAt, updatedAt: startedAt });
      store.createAgentRun({ id: "completed-run", routeId: "fast", sessionId: "completed-session", status: "running", createdAt: startedAt, updatedAt: startedAt, lastSequence: 0 });
      store.appendAgentEvent({ protocolVersion: "1", runId: "completed-run", sequence: 1, timestamp: startedAt, type: "run.started", data: {} });
      store.appendAgentEvent({ protocolVersion: "1", runId: "completed-run", sequence: 2, timestamp: completedAt, type: "assistant.delta", data: { text: "Finished answer", requestId: "request-finished" } });
      store.appendAgentEvent({ protocolVersion: "1", runId: "completed-run", sequence: 3, timestamp: completedAt, type: "assistant.completed", data: { requestId: "request-finished" } });

      expect(store.recoverInterruptedAgentRuns()).toBe(0);
      expect(store.getAgentRun("completed-run")).toMatchObject({ status: "completed" });
      expect(store.latestSessionAgentRun("completed-session")).toBeUndefined();
      expect(store.agentEventsAfter("completed-run", 0).at(-1)).toMatchObject({ type: "run.completed", data: { recovered: true } });
      expect(store.transcriptAfter("completed-session", 0)).toContainEqual(expect.objectContaining({
        kind: "message",
        role: "assistant",
        content: expect.objectContaining({ text: "Finished answer", phase: "final", requestId: "request-finished", eventSequence: 2 }),
      }));
    } finally { store.close(); }
  });

  it("reopens an orphaned continuation claim without reopening consumed sources", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    const request = { model: "fast", accessMode: "full" as const, messages: [{ role: "user" as const, content: "continue" }] };
    store.createAgentRun({ id: "source", routeId: "fast", status: "running", createdAt: now, updatedAt: now, lastSequence: 0 }, request);
    store.appendAgentEvent({ protocolVersion: "1", runId: "source", sequence: 1, timestamp: now, type: "run.failed", data: { error: "lost" } });
    expect(store.claimAgentRunResume("source")).toBe(true);
    store.recoverInterruptedAgentRuns();
    expect(store.getAgentRun("source")?.resumable).toBe(true);
    expect(store.claimAgentRunResume("source")).toBe(true);
    store.createAgentRun({ id: "child", routeId: "fast", status: "queued", createdAt: now, updatedAt: now, lastSequence: 0 }, request, "source");
    store.recoverInterruptedAgentRuns();
    expect(store.getAgentRun("source")?.resumable).toBe(false);
    store.close();
  });

  it("maps one client request identity to one durable run", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    const request = { model: "fast", clientRequestId: "desktop:request-1", accessMode: "full" as const, messages: [{ role: "user" as const, content: "once" }] };
    store.createAgentRun({ id: "run-once", routeId: "fast", status: "queued", createdAt: now, updatedAt: now, lastSequence: 0 }, request);
    expect(store.agentRunForClientRequest("desktop:request-1")?.id).toBe("run-once");
    expect(() => store.createAgentRun({ id: "run-duplicate", routeId: "fast", status: "queued", createdAt: now, updatedAt: now, lastSequence: 0 }, request)).toThrow();
    expect(store.getAgentRun("run-duplicate")).toBeUndefined();
    store.close();
  });

  it("commits terminal status and replay events atomically", () => {
    const store = SqliteStore.memory();
    const now = new Date(0).toISOString();
    const request = { model: "fast", messages: [{ role: "user" as const, content: "finish" }] };
    store.createAgentRun({ id: "atomic-run", routeId: "fast", status: "queued", createdAt: now, updatedAt: now, lastSequence: 0 }, request);
    store.appendAgentEvent({ protocolVersion: "1", runId: "atomic-run", sequence: 1, timestamp: now, type: "run.started", data: {} });
    expect(store.getAgentRun("atomic-run")?.status).toBe("running");
    store.appendAgentEvent({ protocolVersion: "1", runId: "atomic-run", sequence: 2, timestamp: now, type: "run.completed", data: {} });
    expect(store.getAgentRun("atomic-run")).toEqual(expect.objectContaining({
      status: "completed",
      lastSequence: 2,
      resumable: false,
      checkpoint: expect.objectContaining({ phase: "completed", sequence: 2 }),
    }));
    expect(store.agentEventsAfter("atomic-run", 1).map((event) => event.type)).toEqual(["run.completed"]);
    store.close();
  });
});

describe("atomic conversation projection", () => {
  it("makes partial output durable immediately, keeps its identity, and rolls it back with the event", () => {
    const store = SqliteStore.memory();
    const timestamp = new Date(0).toISOString();
    try {
      store.createSession({ id: "s", title: "S", status: "active", createdAt: timestamp, updatedAt: timestamp });
      store.createAgentRun({ id: "r", sessionId: "s", routeId: "default", status: "running", lastSequence: 0, createdAt: timestamp, updatedAt: timestamp });
      const emit = (sequence: number, text: string) => store.appendAgentEvent({ protocolVersion: "1", runId: "r", sequence, timestamp, type: "assistant.delta", data: { text } });
      emit(1, "hello");
      const first = store.transcriptAfter("s", 0).find(entry => entry.kind === "message")!;
      expect(first.content).toMatchObject({ text: "hello", streaming: true });
      emit(2, " world");
      expect(store.getTranscriptEntry(first.id)?.content.text).toBe("hello world");
      expect(() => store.withImmediateTransaction(() => { emit(3, " lost"); throw new Error("crash"); })).toThrow("crash");
      expect(store.getAgentRun("r")?.lastSequence).toBe(2);
      expect(store.agentEventsAfter("r", 2)).toEqual([]);
      expect(store.getTranscriptEntry(first.id)?.content.text).toBe("hello world");
      store.recoverInterruptedAgentRuns();
      const messages = store.transcriptAfter("s", 0).filter(entry => entry.kind === "message");
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ id: first.id, content: { text: "hello world", streaming: false } });
    } finally { store.close(); }
  });
});
