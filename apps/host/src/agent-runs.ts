import type { AgentEventEnvelope, AgentEventType, AgentQueueItem, AgentRunRecord, AgentRunRequest, ArtifactRecord, QueueUpdatedEvent, SubagentRoleDefinition } from "@fitz/protocol";
import { AGENT_PROTOCOL_VERSION } from "@fitz/protocol";
import type { RequestStartupEvent } from "@fitz/protocol";
import type { ExecutionIntentPriority } from "@fitz/protocol";
import { OwnerFairQueue, type InferenceScheduler, type ScheduledStream } from "@fitz/inference-core";
import type { AgentRuntime, AgentRuntimeEvent, AgentRuntimeRun } from "@fitz/agent-core";
import { randomUUID } from "node:crypto";
import type { SqliteStore } from "@fitz/storage";
import { completePlanAfterAnswer } from "./agent-plan-tools.js";

interface AgentQueueJob {
  id: string;
  request: AgentRunRequest;
  ownerUserId?: string;
  ownerDeviceId?: string;
  stream: AgentRuntimeRun | ScheduledStream | undefined;
  cancelRequested: boolean;
  shutdownRequested: boolean;
}

export interface SubagentRunResult {
  run: AgentRunRecord;
  text: string;
}

export interface SubagentRunInput {
  parentRunId: string;
  role: SubagentRoleDefinition;
  request: Omit<AgentRunRequest, "delegation" | "sessionId">;
  ownerUserId?: string;
  planItemId?: string;
  signal?: AbortSignal;
}

export interface SubagentLaunch {
  run: AgentRunRecord;
  result: Promise<SubagentRunResult>;
}

export class AgentQueueCapacityError extends Error {
  constructor() { super("The agent request queue is at capacity"); this.name = "AgentQueueCapacityError"; }
}

export class AgentCoordinatorClosedError extends Error {
  constructor() { super("The agent runtime is shutting down"); this.name = "AgentCoordinatorClosedError"; }
}

export class AgentRunCoordinator {
  readonly #queue = new OwnerFairQueue<AgentQueueJob>((job) => job.ownerUserId ?? "local");
  readonly #listeners = new Map<string, Set<(event: AgentEventEnvelope) => void>>();
  readonly #active = new Map<string, AgentQueueJob>();
  readonly #tasks = new Set<Promise<void>>();
  readonly #completionTasks = new Set<Promise<void>>();
  readonly #activeSubagents = new Map<string, AgentQueueJob>();
  readonly #latestModelRequest = new Map<string, string>();
  #accepting = true;
  /** Fired once per run after it reaches a terminal state, so the safety layer can sweep retention. */
  constructor(private readonly store: SqliteStore, private readonly scheduler: InferenceScheduler, private readonly runtime?: AgentRuntime, private readonly onRunCompleted?: (runId: string) => void | Promise<void>, private readonly maxDepth = 256, private readonly maxConcurrent = 4, private readonly maxConcurrentPerOwner = 1, private readonly getIntentPriority?: (intentId: string) => ExecutionIntentPriority | undefined) {
    if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new TypeError("Agent queue capacity must be a positive integer");
    if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new TypeError("Agent concurrency must be a positive integer");
    if (!Number.isInteger(maxConcurrentPerOwner) || maxConcurrentPerOwner < 1) throw new TypeError("Per-owner agent concurrency must be a positive integer");
  }

  start(request: AgentRunRequest, ownerUserId?: string, canonicalMessages = request.messages, durableRequest = request, resumeOfRunId?: string, transcriptAttachments: readonly ArtifactRecord[] = [], ownerDeviceId?: string): AgentRunRecord {
    if (!this.#accepting) throw new AgentCoordinatorClosedError();
    if (this.#queue.length + this.#active.size >= this.maxDepth) throw new AgentQueueCapacityError();
    const id = randomUUID(); const now = new Date().toISOString();
    const run: AgentRunRecord = { id, routeId: request.model, status: "queued", createdAt: now, updatedAt: now, lastSequence: 0, ...(ownerUserId ? { ownerUserId } : {}), ...(ownerDeviceId ? { ownerDeviceId } : {}), ...(request.sessionId ? { sessionId: request.sessionId } : {}) };
    // Claim the client request identity before adding canonical messages. A
    // concurrent retry then fails at the unique run-state boundary and cannot
    // duplicate the user's prompt in the transcript.
    this.store.createAgentRun(run, durableRequest, resumeOfRunId);
    try {
      const attachmentMessageIndex = canonicalMessages.findLastIndex((message) => message.role === "user");
      if (request.sessionId) for (const [index, message] of canonicalMessages.entries()) this.store.appendTranscriptEntry({ id: randomUUID(), sessionId: request.sessionId, kind: "message", role: message.role, content: { text: message.content, ...(message.name ? { name: message.name } : {}), ...(index === attachmentMessageIndex && transcriptAttachments.length ? { attachments: transcriptAttachments.map(transcriptAttachment) } : {}) }, createdAt: now });
      if (request.sessionId) this.store.appendTranscriptEntry({
        id: startupTranscriptId(id),
        sessionId: request.sessionId,
        kind: "startup",
        role: "system",
        content: { runId: id, eventSequence: 0, status: "running", phase: "engine", steps: [] },
        createdAt: now,
      });
      this.#emit(id, "run.created", { routeId: request.model, ...(resumeOfRunId ? { resumeOfRunId } : {}) });
      if (request.clientRetryCount) this.#emit(id, "run.retry", { attempt: request.clientRetryCount + 1, reason: "The desktop lost contact while submitting this message." });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try { this.#emit(id, "run.failed", { error: message }); }
      catch { this.store.updateAgentRun(id, "failed", message); /* the original storage failure remains primary */ }
      throw error;
    }
    this.#queue.enqueue({ id, request, stream: undefined, cancelRequested: false, shutdownRequested: false, ...(ownerUserId ? { ownerUserId } : {}), ...(ownerDeviceId ? { ownerDeviceId } : {}) }); this.#publishQueue(); this.#pump();
    return this.store.getAgentRun(id)!;
  }

  /** Launches a durable child immediately. Its result promise is intentionally
   * separate so a tool call can hand control straight back to the parent. */
  launchSubagent(input: SubagentRunInput): SubagentLaunch {
    if (!this.#accepting) throw new AgentCoordinatorClosedError();
    const parentRequest = this.store.getAgentRunRequest(input.parentRunId);
    const parentRun = this.store.getAgentRun(input.parentRunId);
    if (!parentRequest) throw new Error(`Parent agent run ${input.parentRunId} was not found`);
    if (parentRequest.delegation) throw new Error("Subagents cannot delegate to other subagents");
    if (input.signal?.aborted) throw abortError();
    const { enabled: _enabled, ...roleSnapshot } = input.role;
    const request: AgentRunRequest = {
      ...input.request,
      ...(parentRun?.sessionId ? { sessionId: parentRun.sessionId } : {}),
      delegation: { role: roleSnapshot, parentRunId: input.parentRunId, ...(input.planItemId ? { planItemId: input.planItemId } : {}) },
    };
    const id = randomUUID();
    const now = new Date().toISOString();
    const run: AgentRunRecord = {
      id,
      routeId: request.model,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      lastSequence: 0,
      ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      ...(parentRun?.ownerDeviceId ? { ownerDeviceId: parentRun.ownerDeviceId } : {}),
    };
    this.store.createAgentRun(run, request);
    this.#emit(id, "run.created", { routeId: request.model, subagent: true, roleId: input.role.id, roleVersion: input.role.version, parentRunId: input.parentRunId, ...(input.planItemId ? { planItemId: input.planItemId } : {}) });
    const job: AgentQueueJob = { id, request, stream: undefined, cancelRequested: false, shutdownRequested: false, ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}), ...(parentRun?.ownerDeviceId ? { ownerDeviceId: parentRun.ownerDeviceId } : {}) };
    this.#activeSubagents.set(id, job);
    const cancel = () => { job.cancelRequested = true; job.stream?.cancel(); };
    input.signal?.addEventListener("abort", cancel, { once: true });
    const task = this.#runJob(job);
    this.#tasks.add(task);
    const result = (async (): Promise<SubagentRunResult> => {
      try { await task; }
      finally {
        this.#tasks.delete(task);
        this.#activeSubagents.delete(id);
        input.signal?.removeEventListener("abort", cancel);
      }
      const completed = this.store.getAgentRun(id)!;
      const text = this.store.agentEventsAfter(id, 0)
        .filter((event) => event.type === "assistant.delta")
        .map((event) => String(event.data.text ?? ""))
        .join("");
      return { run: completed, text };
    })();
    return { run: this.store.getAgentRun(id)!, result };
  }

  /** Compatibility helper for callers that deliberately need a blocking child. */
  async runSubagent(input: SubagentRunInput): Promise<SubagentRunResult> {
    return this.launchSubagent(input).result;
  }

  get(id: string): AgentRunRecord | undefined { return this.store.getAgentRun(id); }
  /** Mirror model-request boundaries into the run ledger. Assistant deltas are
   * stamped from this identity so telemetry never has to guess from wall-clock
   * proximity which request produced a message. */
  recordModelRequest(event: QueueUpdatedEvent): void {
    if (event.data.kind !== "chat" || !event.data.runId) return;
    // Keep model queue placement on the run stream so startup UI never has
    // to infer this request's wait from the global engine state.
    const run = this.store.getAgentRun(event.data.runId);
    if (!run || run.status === "completed" || run.status === "failed" || run.status === "cancelled" || run.status === "interrupted") return;
    if (event.data.status === "started") this.#latestModelRequest.set(event.data.runId, event.data.requestId);
    this.#emit(event.data.runId, "model.request.updated", {
      requestId: event.data.requestId,
      routeId: event.data.routeId,
      lane: event.data.lane,
      status: event.data.status,
      position: event.data.position,
      depth: event.data.depth,
      lifecycleSequence: event.sequence,
    });
  }
  recordStartupProgress(event: RequestStartupEvent): void {
    const runId = event.data.runId;
    if (!runId) return;
    const run = this.store.getAgentRun(runId);
    if (!run || !["queued", "running"].includes(run.status)) return;
    this.#emit(runId, "model.startup.updated", event.data);
  }
  recordClientRetry(runId: string, retryCount: number): void {
    const attempt = retryCount + 1;
    const exists = this.store.agentEventsAfter(runId, 0).some((event) => event.type === "run.retry" && event.data.attempt === attempt);
    if (!exists) this.#emit(runId, "run.retry", { attempt, reason: "The desktop lost contact while submitting this message." });
  }
  getSessionRecovery(sessionId: string): AgentRunRecord | undefined { return this.store.latestSessionAgentRun(sessionId); }
  list(ownerUserId?: string, limit = 100): AgentRunRecord[] { return this.store.listAgentRuns(ownerUserId, limit); }
  queue(ownerUserId?: string): AgentQueueItem[] {
    const active = [...this.#active.values()]; const queued = this.#queue.values(); const jobs = [...active, ...queued]; const depth = jobs.length;
    return jobs.map((job, index) => {
      const run = this.store.getAgentRun(job.id)!; const session = run.sessionId ? this.store.getSession(run.sessionId) : undefined; const project = session?.projectId ? this.store.getProject(session.projectId) : undefined;
      const status: AgentQueueItem["status"] = this.#active.has(job.id) ? "running" : "queued";
      return { runId: job.id, routeId: run.routeId, status, position: status === "running" ? 0 : index - active.length + 1, depth, createdAt: run.createdAt, ...(run.ownerUserId ? { ownerUserId: run.ownerUserId } : {}), ...(run.sessionId ? { sessionId: run.sessionId } : {}), ...(session ? { sessionTitle: session.title } : {}), ...(project ? { projectName: project.name } : {}) };
    }).filter((item) => !ownerUserId || item.ownerUserId === ownerUserId);
  }
  eventsAfter(id: string, after: number): AgentEventEnvelope[] { return this.store.agentEventsAfter(id, after); }
  subscribe(id: string, listener: (event: AgentEventEnvelope) => void): () => void { const listeners = this.#listeners.get(id) ?? new Set(); listeners.add(listener); this.#listeners.set(id, listeners); return () => { listeners.delete(listener); if (listeners.size === 0) this.#listeners.delete(id); }; }
  cancel(id: string): boolean {
    const active = this.#active.get(id);
    if (active) {
      active.cancelRequested = true;
      active.stream?.cancel();
      this.#cancelSubagentsForParent(id);
      return true;
    }
    const activeSubagent = this.#activeSubagents.get(id);
    if (activeSubagent) {
      activeSubagent.cancelRequested = true;
      activeSubagent.stream?.cancel();
      return true;
    }
    const job = this.#queue.values().find((candidate) => candidate.id === id); if (!job || !this.#queue.remove(job)) return false;
    this.#emit(id, "run.cancelled", { queued: true }); this.#cancelSubagentsForParent(id); this.#publishQueue(); this.#notifyCompletion(id); return true;
  }
  /** Queue a steering message into the currently running stream. The run must be actively streaming and its runtime must support steering. */
  async steer(runId: string, text: string): Promise<boolean> {
    const job = this.#active.get(runId);
    if (!job) return false;
    const stream = job.stream;
    if (!stream || typeof (stream as AgentRuntimeRun).steer !== "function") return false;
    await (stream as AgentRuntimeRun).steer!(text);
    return true;
  }

  /** Stop admission, mark queued work resumable, cancel active state machines,
   * and wait until no run can write to storage anymore. */
  async shutdown(): Promise<void> {
    if (!this.#accepting) {
      await Promise.allSettled([...this.#tasks]);
      await Promise.allSettled([...this.#completionTasks]);
      return;
    }
    this.#accepting = false;
    for (let job = this.#queue.dequeue(); job; job = this.#queue.dequeue()) {
      job.shutdownRequested = true;
      this.#emit(job.id, "run.interrupted", { error: "host_shutdown", resumable: true, queued: true });
      this.#notifyCompletion(job.id);
    }
    for (const job of this.#active.values()) {
      job.shutdownRequested = true;
      job.stream?.cancel();
    }
    for (const job of this.#activeSubagents.values()) {
      job.shutdownRequested = true;
      job.stream?.cancel();
    }
    this.#publishQueue();
    await Promise.allSettled([...this.#tasks]);
    await Promise.allSettled([...this.#completionTasks]);
  }

  #pump(): void {
    while (this.#accepting && this.#active.size < this.maxConcurrent) {
      const job = this.#queue.dequeueWhere((candidate) => this.#activeForOwner(candidate.ownerUserId) < this.maxConcurrentPerOwner);
      if (!job) break;
      this.#active.set(job.id, job);
      this.#publishQueue();
      const task = this.#runJob(job);
      this.#tasks.add(task);
      const settled = () => {
        this.#tasks.delete(task);
        this.#active.delete(job.id);
        job.stream = undefined;
        this.#publishQueue();
        this.#pump();
      };
      void task.then(settled, settled);
    }
  }

  async #runJob(job: AgentQueueJob): Promise<void> {
    try {
      job.stream = this.#createStream(job.request, job.ownerUserId, job.ownerDeviceId, job.id);
      if ("requestId" in job.stream && typeof job.stream.requestId === "string") this.#latestModelRequest.set(job.id, job.stream.requestId);
      if (job.cancelRequested || job.shutdownRequested) job.stream.cancel();
      await this.#consume(job, job.stream);
      this.#notifyCompletion(job.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#emit(job.id, job.shutdownRequested ? "run.interrupted" : "run.failed", { error: job.shutdownRequested ? "host_shutdown" : message, ...(job.shutdownRequested ? { resumable: true } : {}) });
      this.#notifyCompletion(job.id);
    } finally {
      this.#latestModelRequest.delete(job.id);
    }
  }

  #createStream(request: AgentRunRequest, ownerUserId: string | undefined, ownerDeviceId: string | undefined, runId: string): AgentRuntimeRun | ScheduledStream {
    // The runId is threaded into the runtime so the safety layer can scope its trash,
    // snapshots and action log to this exact run.
    const intentPriority = request.executionIntentId ? this.getIntentPriority?.(request.executionIntentId) : undefined;
    return this.runtime
      ? this.runtime.run(request, undefined, { runId, ...(ownerUserId ? { ownerUserId } : {}), ...(ownerDeviceId ? { ownerDeviceId } : {}), ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.executionIntentId ? { intentId: request.executionIntentId } : {}), ...(intentPriority ? { priority: intentPriority } : {}), ...(request.intentReservationId ? { intentReservationId: request.intentReservationId } : {}) })
      : this.scheduler.enqueue(request.model, { messages: request.messages, ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}), ...(request.temperature !== undefined ? { temperature: request.temperature } : {}), ...(ownerUserId ? { userId: ownerUserId } : {}) }, undefined, { ...(ownerUserId ? { ownerUserId } : {}), ...(ownerDeviceId ? { ownerDeviceId } : {}), ...(request.sessionId ? { sessionId: request.sessionId } : {}), ...(request.executionIntentId ? { intentId: request.executionIntentId } : {}), ...(intentPriority ? { priority: intentPriority } : {}), ...(request.intentReservationId ? { reservationId: request.intentReservationId } : {}), runId, label: "Agent response" }, request.intentReservationId);
  }
  async #consume(job: AgentQueueJob, stream: AgentRuntimeRun | ScheduledStream): Promise<void> {
    const id = job.id;
    this.#emit(id, "run.started", {});
    let assistantText = ""; let reasoningText = ""; let assistantRequestId: string | undefined; let reasoningRequestId: string | undefined;
    let assistantFrom = 0; let assistantThrough = 0; let reasoningFrom = 0; let reasoningThrough = 0;
    const flushAssistant = (phase: "commentary" | "final") => { const emitted = Boolean(assistantText); if (assistantText) this.#appendAssistantTranscript(id, assistantText, phase, assistantFrom, assistantThrough, assistantRequestId); assistantText = ""; assistantFrom = 0; assistantThrough = 0; assistantRequestId = undefined; return emitted; };
    const flushReasoning = () => { if (reasoningText) this.#appendReasoningTranscript(id, reasoningText, reasoningFrom, reasoningThrough, reasoningRequestId); reasoningText = ""; reasoningFrom = 0; reasoningThrough = 0; reasoningRequestId = undefined; };
    try {
      for await (const delta of stream) {
        const normalized = normalizeRuntimeEvent(delta);
        const requestId = this.#latestModelRequest.get(id);
        if (requestId && (normalized.type === "assistant.delta" || normalized.type === "reasoning.delta" || normalized.type === "reasoning.completed" || normalized.type === "tool.started" || normalized.type === "tool.completed")) normalized.data.requestId = requestId;
        const event = this.#emit(id, normalized.type, normalized.data);
        if (event.type === "assistant.delta") { if (!assistantFrom) { assistantFrom = event.sequence; assistantRequestId = stringValue(event.data.requestId); } assistantThrough = event.sequence; assistantText += String(event.data.text ?? ""); }
        if (event.type === "reasoning.delta") { if (!reasoningFrom) { reasoningFrom = event.sequence; reasoningRequestId = stringValue(event.data.requestId); } reasoningThrough = event.sequence; reasoningText += String(event.data.text ?? ""); }
        if (event.type === "tool.started" || event.type === "tool.approval.requested" || event.type === "user.steer") { flushAssistant("commentary"); flushReasoning(); }
        if (event.type === "reasoning.completed") flushReasoning();
        if (event.type === "user.steer") { const text = String(event.data.text ?? ""); const sessionId = this.store.getAgentRun(id)?.sessionId; if (sessionId && text) this.store.appendTranscriptEntry({ id: `agent-event:${id}:user-steer:${event.sequence}`, sessionId, kind: "message", role: "user", content: { text, runId: id, eventSequence: event.sequence }, createdAt: event.timestamp }); }
        this.#appendToolTranscript(id, event);
      }
      const completedNormally = !job.shutdownRequested && !job.cancelRequested;
      if (completedNormally) this.#emit(id, "assistant.completed", { ...(assistantRequestId ? { requestId: assistantRequestId } : {}) });
      const finalRequestId = assistantRequestId;
      const emittedFinal = flushAssistant("final"); flushReasoning();
      if (job.shutdownRequested) this.#emit(id, "run.interrupted", { error: "host_shutdown", resumable: true });
      else if (job.cancelRequested) this.#emit(id, "run.cancelled", {});
      else {
        if (emittedFinal && this.store.getAgentRunPlan(id)?.status === "ready_for_answer") completePlanAfterAnswer(this.store, id);
        const finalUsage = (() => {
          if (!emittedFinal || !finalRequestId) return undefined;
          try {
            return this.store.listRequestUsageForRun(id).find((usage) => usage.id === finalRequestId && usage.kind === "chat" && usage.status === "completed");
          } catch { return undefined; /* Optional telemetry must not fail the run. */ }
        })();
        this.#emit(id, "run.completed", finalUsage ? { usage: finalUsage } : {});
      }
    } catch (error) {
      flushAssistant("final"); flushReasoning(); const cancelled = error instanceof Error && error.name === "AbortError"; const message = error instanceof Error ? error.message : String(error);
      if (job.shutdownRequested) this.#emit(id, "run.interrupted", { error: "host_shutdown", resumable: true });
      else if (job.cancelRequested) this.#emit(id, "run.cancelled", { error: message });
      else if (cancelled) this.#emit(id, "run.interrupted", { error: "runtime_interrupted", detail: message, resumable: true });
      else this.#emit(id, "run.failed", { error: message });
    }
  }
  #activeForOwner(ownerUserId: string | undefined): number { const owner = ownerUserId ?? "local"; return [...this.#active.values()].filter((job) => (job.ownerUserId ?? "local") === owner).length; }
  #cancelSubagentsForParent(parentRunId: string): void {
    for (const job of this.#activeSubagents.values()) {
      if (job.request.delegation?.parentRunId !== parentRunId) continue;
      job.cancelRequested = true;
      job.stream?.cancel();
    }
  }
  #notifyCompletion(runId: string): void {
    if (!this.onRunCompleted) return;
    let task: Promise<void>;
    try { task = Promise.resolve(this.onRunCompleted(runId)); }
    catch { return; /* retention cleanup must never corrupt run state */ }
    const guarded = task.catch(() => undefined);
    this.#completionTasks.add(guarded);
    void guarded.then(() => this.#completionTasks.delete(guarded));
  }
  #publishQueue(): void { const depth = this.#queue.length + this.#active.size; for (const job of this.#active.values()) this.#emit(job.id, "run.queue.updated", { status: "running", position: 0, depth }); this.#queue.values().forEach((job, index) => this.#emit(job.id, "run.queue.updated", { status: "queued", position: index + 1, depth })); }
  #emit(runId: string, type: AgentEventType, data: Record<string, unknown>): AgentEventEnvelope {
    const run = this.store.getAgentRun(runId);
    if (!run) throw new Error(`Agent run ${runId} disappeared`);
    const event: AgentEventEnvelope = { protocolVersion: AGENT_PROTOCOL_VERSION, runId, sequence: run.lastSequence + 1, timestamp: new Date().toISOString(), type, data };
    this.store.appendAgentEvent(event);
    if (type === "model.startup.updated") this.#persistStartup(runId, event, data);
    if (type === "run.failed" || type === "run.cancelled" || type === "run.interrupted" || type === "run.completed") this.#finishPersistedStartup(runId, event);
    if (type === "run.retry" || type === "run.failed") this.#appendRunNotice(runId, event);
    for (const listener of this.#listeners.get(runId) ?? []) listener(event);
    return event;
  }
  #persistStartup(runId: string, event: AgentEventEnvelope, data: Record<string, unknown>): void {
    const run = this.store.getAgentRun(runId);
    if (!run?.sessionId) return;
    const id = startupTranscriptId(runId);
    const existing = this.store.getTranscriptEntry(id);
    if (existing?.content.status === "completed") return;
    this.store.upsertTranscriptEntry({
      id,
      sessionId: run.sessionId,
      kind: "startup",
      role: "system",
      content: { ...data, runId, eventSequence: event.sequence, status: data.phase === "first-token" ? "completed" : "running" },
      createdAt: existing?.createdAt ?? run.createdAt,
    });
  }
  #finishPersistedStartup(runId: string, event: AgentEventEnvelope): void {
    const run = this.store.getAgentRun(runId);
    if (!run?.sessionId) return;
    const id = startupTranscriptId(runId);
    const existing = this.store.getTranscriptEntry(id);
    if (!existing || existing.content.status === "completed") return;
    const cancelled = event.type === "run.cancelled";
    this.store.upsertTranscriptEntry({
      id,
      sessionId: run.sessionId,
      kind: "startup",
      role: "system",
      content: {
        ...existing.content,
        runId,
        eventSequence: event.sequence,
        status: cancelled ? "cancelled" : "failed",
        detail: String(event.data.error ?? (event.type === "run.completed" ? "No token was returned" : "Response preparation failed")),
      },
      createdAt: existing.createdAt,
    });
  }
  #appendAssistantTranscript(runId: string, text: string, phase: "commentary" | "final", fromSequence: number, eventSequence: number, requestId?: string): void { const sessionId = this.store.getAgentRun(runId)?.sessionId; if (sessionId && text) this.store.appendTranscriptEntry({ id: `agent-event:${runId}:message:${fromSequence}-${eventSequence}`, sessionId, kind: "message", role: "assistant", content: { text, runId, phase, eventSequence, ...(requestId ? { requestId } : {}) }, createdAt: new Date().toISOString() }); }
  /** Reasoning is stored under its own transcript kind so it never round-trips into model context or renders as a chat message. */
  #appendReasoningTranscript(runId: string, text: string, fromSequence: number, eventSequence: number, requestId?: string): void { const sessionId = this.store.getAgentRun(runId)?.sessionId; if (sessionId && text) this.store.appendTranscriptEntry({ id: `agent-event:${runId}:reasoning:${fromSequence}-${eventSequence}`, sessionId, kind: "reasoning", role: "assistant", content: { text, runId, eventSequence, ...(requestId ? { requestId } : {}) }, createdAt: new Date().toISOString() }); }
  #appendToolTranscript(runId: string, event: AgentEventEnvelope): void { const sessionId = this.store.getAgentRun(runId)?.sessionId; if (!sessionId || (event.type !== "tool.started" && event.type !== "tool.completed")) return; this.store.appendTranscriptEntry({ id: `agent-event:${runId}:${event.type}:${event.sequence}`, sessionId, kind: event.type === "tool.started" ? "tool-call" : "tool-result", role: "tool", content: { ...event.data, runId, eventSequence: event.sequence }, createdAt: event.timestamp }); }
  #appendRunNotice(runId: string, event: AgentEventEnvelope): void { const sessionId = this.store.getAgentRun(runId)?.sessionId; if (!sessionId) return; this.store.appendTranscriptEntry({ id: `agent-event:${runId}:${event.type}:${event.sequence}`, sessionId, kind: "run-notice", role: "system", content: { type: event.type === "run.retry" ? "retry" : "failure", ...event.data, runId, eventSequence: event.sequence }, createdAt: event.timestamp }); }
}

function transcriptAttachment(artifact: ArtifactRecord) {
  return {
    id: artifact.id,
    name: artifact.name,
    mimeType: artifact.mimeType,
    kind: artifact.kind,
    byteSize: artifact.byteSize,
  };
}

function startupTranscriptId(runId: string): string { return `agent-run:${runId}:startup`; }

function abortError(): Error {
  return Object.assign(new Error("Subagent run cancelled"), { name: "AbortError" });
}

function normalizeRuntimeEvent(event: AgentRuntimeEvent | { text: string; finishReason?: string; promptTokens?: number; completionTokens?: number }): { type: AgentEventType; data: Record<string, unknown> } {
  if ("type" in event) { if (event.type === "prompt.provenance") return { type: event.type, data: { promptId: event.id, promptVersion: event.version, sha256: event.sha256, sections: event.sections } }; if (event.type === "assistant.delta") return { type: event.type, data: { text: event.text } }; if (event.type === "reasoning.delta") return { type: event.type, data: { text: event.text } }; if (event.type === "reasoning.completed") return { type: event.type, data: {} }; if (event.type === "user.steer") return { type: event.type, data: { text: event.text } }; return { type: event.type, data: { toolCallId: event.toolCallId, toolName: event.toolName, ...((event.type === "tool.started" || event.type === "tool.approval.requested") && event.input !== undefined ? { input: event.input } : {}), ...((event.type === "tool.approval.requested" || event.type === "tool.approval.resolved") ? { approvalId: event.approvalId } : {}), ...(event.type === "tool.approval.resolved" ? { decision: event.decision } : {}), ...(event.type === "tool.completed" ? { result: event.result, ...(event.isError !== undefined ? { isError: event.isError } : {}) } : {}) } }; }
  return { type: "assistant.delta", data: { text: event.text, ...(event.finishReason ? { finishReason: event.finishReason } : {}), ...(event.promptTokens !== undefined ? { promptTokens: event.promptTokens } : {}), ...(event.completionTokens !== undefined ? { completionTokens: event.completionTokens } : {}) } };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}
