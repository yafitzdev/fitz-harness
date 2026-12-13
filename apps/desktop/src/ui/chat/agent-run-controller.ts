import { reconnectDelay } from "@fitz/connectivity/reconnect";
import type { ActionFeedback } from "../primitives/action-status.js";
import type { AgentEffort, ConversationRunState, RequestUsageRecord } from "@fitz/protocol";
import { AgentEventProjector, type AgentRunActivity, type Json } from "./agent-event-projector.js";

export type { AgentRunActivity } from "./agent-event-projector.js";

export interface AgentRunRequest {
  model: string;
  effort: AgentEffort;
  max_tokens: number;
  temperature: number;
  sessionId: string;
  accessMode: string;
  clientRequestId?: string;
  executionIntentId?: string;
  persistedMessageId?: string;
  messages: Array<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
}

export interface AgentRunControllerOptions {
  /** Follow the chat's queued or running reply, if it has one: after the host
   * refused a start because a reply is still going, or after an interrupted
   * run that the host may have continued on its own (host restart). */
  followSessionRun?: (sessionId: string) => void;
  /** Classifies a creation failure as the chat's existing reply. */
  isActiveRunConflict?: (error: unknown) => boolean;
  messages: HTMLElement;
  activity: AgentRunActivity;
  api: (path: string, method?: string, body?: unknown) => Promise<Json>;
  /** Subscribe to the host's normalized live agent feed. Polling remains a
   * compatibility fallback for tests and older shells. */
  subscribeAgentEvents?: (
    input: { runId: string; after: number },
    listener: (message: AgentEventStreamMessage) => void,
  ) => () => void;
  /** Gives the browser a paint boundary between native reasoning deltas. */
  yieldToPaint?: () => Promise<void>;
  appendAssistant: (runId: string, createdAt?: string, requestId?: string) => HTMLElement;
  appendAssistantDelta: (target: HTMLElement, delta: string) => void;
  replaceAssistant: (target: HTMLElement, text: string) => void;
  /** Reads the host's durable final transcript when the live relay reaches
   * completion so the rendered answer can be reconciled with durable state. */
  loadFinalAssistant?: (runId: string) => Promise<{ text: string; createdAt?: string; requestId?: string } | undefined>;
  runStateForRun?: (runId: string) => ConversationRunState | undefined;
  appendSystem: (message: string) => void;
  appendChangeSummary: (files: Array<{ path: string; action: "edited" | "created" }>) => void;
  registerGeneratedFile?: (path: string, action: "edited" | "created") => void;
  addTokenEstimate: (text: string) => void;
  /** Reset the live context estimate to an authoritative number (e.g. after an automatic compaction). */
  recalibrateEstimate: (tokens: number) => void;
  setStatus: (label: string, state: string) => void;
  setEngineState: (state: string) => void;
  refreshControls: () => void;
  queueVisible: () => boolean;
  refreshQueue: () => void | Promise<void>;
  showStatus: ActionFeedback;
  errorMessage: (error: unknown) => string;
  terminalReplayError: (error: unknown) => boolean;
  /** Replace the composer-adjacent plan artifact with the newest durable revision. */
  updatePlan: (result: unknown) => void;
  /** Remove the plan after the run has emitted its terminal answer/state. */
  clearPlan: () => void;
  /** Refresh runtime-derived capabilities after a run may have loaded a model. */
  onRunSettled?: () => void | Promise<void>;
  onIdle?: () => void;
  refreshAssistantPerformance?: (runId: string) => void | Promise<void>;
  applyAssistantPerformance?: (runId: string, usage: RequestUsageRecord) => void;
  /** Whether the chat that owns a settled run is still displayed. This lets
   * background reconciliation finish after the controller becomes idle. */
  isSessionCurrent?: (sessionId: string | undefined) => boolean;
  /** Show the same durable continuation boundary used when reopening a chat. */
  showRecovery?: (run: Json) => void;
  /** Start following an asynchronous image/audio/video job submitted by an agent tool. */
  onMediaJobSubmitted?: (jobId: string, toolName: string) => void;
}

type AgentEventStreamMessage =
  | { type: "event"; event: Json }
  | { type: "end" }
  | { type: "error"; error: string };

type AgentEventStreamDelivery = AgentEventStreamMessage | { type: "idle" };

/** Owns agent-run submission, event replay, reconnect, cancellation, and model warmup state. */
export class AgentRunController {
  readonly #options: AgentRunControllerOptions;
  #runId: string | undefined;
  #sessionId: string | undefined;
  #starting = false;
  #cancelPending = false;
  #lastSequence = 0;
  #warmupTimer: ReturnType<typeof setTimeout> | undefined;
  #composerHadText = false;
  #generation = 0;
  #submission: { sessionId: string; activity: HTMLElement; startedAt: number; stop: () => void } | undefined;
  #stopStartupPolling: (() => void) | undefined;

  constructor(options: AgentRunControllerOptions) { this.#options = options; }

  get active(): boolean { return this.#starting || Boolean(this.#runId); }
  get runId(): string | undefined { return this.#runId; }
  /** The chat owned by the locally-followed run, independent of selection. */
  get activeSessionId(): string | undefined { return this.#sessionId; }

  beginStartup(sessionId: string, intentId?: string): { stage: (label: string) => void; fail: (message: string) => void } | undefined {
    if (this.active) return undefined;
    this.#stopStartupPolling?.();
    const activity = this.#options.activity.appendRun("Preparing conversation");
    const startedAt = Date.now();
    let stopped = false;
    let observedLoadId: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const submission = { sessionId, activity, startedAt, stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (this.#stopStartupPolling === submission.stop) this.#stopStartupPolling = undefined;
    } };
    this.#stopStartupPolling = submission.stop;
    this.#submission = submission;
    const poll = async () => {
      try {
        const intent = await this.#options.api(`/api/v1/intents/${encodeURIComponent(intentId!)}`);
        if (stopped || !intent.data?.recipeId) return;
        const health = await this.#options.api("/health");
        if (stopped) return;
        if (health.engine?.startupRecipeId === intent.data.recipeId && ["PREPARING", "LOADING"].includes(health.engine.state)) {
          observedLoadId = health.engine.id;
          this.#options.activity.setStartup?.(activity, { phase: "engine", loadId: health.engine.id, admitted: false, steps: health.engine.startupSteps ?? [], progress: health.engine.startupProgress });
        } else if (observedLoadId && health.engine?.id === observedLoadId && ["READY", "BUSY"].includes(health.engine.state)) {
          this.#options.activity.setStartup?.(activity, { phase: "prompt", loadId: observedLoadId, admitted: false, steps: health.engine.startupSteps ?? [] });
        }
      } catch { /* Request submission owns errors; progress remains available. */ }
      finally { if (!stopped) timer = setTimeout(() => void poll(), 500); }
    };
    if (intentId) timer = setTimeout(() => void poll(), 200);
    return {
      stage: (label) => { if (!stopped) this.#options.activity.setRun(activity, label, startedAt); },
      fail: (message) => {
        submission.stop();
        if (this.#submission !== submission) return;
        this.#submission = undefined;
        this.#options.activity.finishStartup?.(activity, "failed", message);
        this.#options.activity.finishWork();
      },
    };
  }

  /** Stop following locally without cancelling the host run. Used when the
   * user switches chats; selecting the chat again reattaches from SQLite. */
  detach(): void {
    this.#stopStartupPolling?.();
    this.#submission = undefined;
    this.#generation += 1;
    this.#runId = undefined;
    this.#sessionId = undefined;
    this.#starting = false;
    this.#cancelPending = false;
    this.#options.refreshControls();
  }

  async attach(run: { id: string; createdAt?: string; sessionId?: string }, afterSequence = 0): Promise<void> {
    if (this.active) return;
    const generation = ++this.#generation;
    const activity = this.#options.activity.appendRun("Reconnecting", run.id);
    const startedAt = Date.parse(run.createdAt ?? "") || Date.now();
    this.#runId = run.id;
    this.#sessionId = typeof run.sessionId === "string" ? run.sessionId : undefined;
    this.#lastSequence = Math.max(0, afterSequence);
    this.#cancelPending = false;
    this.#options.setStatus("Reconnecting", "loading");
    this.#options.refreshControls();
    try { await this.#follow(run.id, activity, startedAt, generation); }
    catch (error) {
      if (this.#generation !== generation) return;
      activity.remove(); this.#options.appendSystem(this.#options.errorMessage(error)); this.#options.setStatus("Disconnected", "error");
    }
    finally { if (this.#generation === generation) { this.#runId = undefined; this.#sessionId = undefined; this.#cancelPending = false; this.#options.refreshControls(); this.#options.onIdle?.(); } }
  }

  async resume(sourceRunId: string, confirmUnsafe = false, onAccepted?: () => void): Promise<void> {
    if (this.active) return;
    const generation = ++this.#generation;
    const activity = this.#options.activity.appendRun("Resuming");
    this.#starting = true;
    this.#sessionId = undefined;
    this.#lastSequence = 0;
    this.#cancelPending = false;
    this.#options.setStatus("Resuming", "loading");
    this.#options.refreshControls();
    try {
      const response = await this.#options.api(`/api/v1/agent/runs/${sourceRunId}/resume`, "POST", { confirmUnsafe });
      if (this.#generation !== generation) return;
      const runId = String(response.data.id);
      this.#options.activity.bindRun?.(activity, runId);
      this.#runId = runId; this.#sessionId = typeof response.data?.sessionId === "string" ? response.data.sessionId : undefined; this.#starting = false;
      onAccepted?.();
      if (this.#cancelPending) await this.cancel();
      await this.#follow(runId, activity, Date.now(), generation);
    } catch (error) {
      if (this.#generation !== generation) return;
      activity.remove();
      this.#options.appendSystem(this.#options.errorMessage(error));
      this.#options.setStatus("Resume failed", "error");
      throw error;
    }
    finally { if (this.#generation === generation) { this.#runId = undefined; this.#sessionId = undefined; this.#starting = false; this.#cancelPending = false; this.#options.refreshControls(); this.#options.onIdle?.(); } }
  }

  resetWarmup(): void {
    this.#composerHadText = false;
    if (this.#warmupTimer) clearTimeout(this.#warmupTimer);
    this.#warmupTimer = undefined;
  }

  scheduleWarmup(prompt: string, model: string): void {
    if (!prompt.length) { this.resetWarmup(); return; }
    // Smart is a consumer-owned cloud endpoint; only the pinned local Default
    // has a host process worth warming while the user types.
    if (model !== "default") return;
    if (this.#composerHadText || this.active || !model) return;
    this.#composerHadText = true;
    this.#warmupTimer = setTimeout(() => {
      this.#warmupTimer = undefined;
      void this.#options.api("/api/v1/inference/warm", "POST", { model })
        .catch(() => { this.#composerHadText = false; });
    }, 120);
  }

  async start(request: AgentRunRequest, onAccepted?: () => void): Promise<void> {
    if (this.active) return;
    const generation = ++this.#generation;
    this.resetWarmup();
    const submission = this.#submission?.sessionId === request.sessionId ? this.#submission : undefined;
    this.#submission = undefined;
    let activity: HTMLElement | undefined = submission?.activity;
    const startedAt = submission?.startedAt ?? Date.now();
    this.#starting = true;
    this.#sessionId = request.sessionId;
    this.#cancelPending = false;
    this.#lastSequence = 0;
    this.#options.setStatus("Queued", "loading");
    this.#options.setEngineState("QUEUED");
    this.#options.refreshControls();
    try {
      activity ??= this.#options.activity.appendRun("Preparing conversation");
      this.#options.activity.setRun(activity, "Preparing conversation", startedAt);
      const durableRequest = { ...request, clientRequestId: request.clientRequestId ?? crypto.randomUUID() };
      let response: Json | undefined;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (this.#generation !== generation) return;
        try { response = await this.#options.api("/api/v1/agent/runs", "POST", { ...durableRequest, ...(attempt ? { clientRetryCount: attempt } : {}) }); break; }
        catch (error) {
          if (this.#generation !== generation) return;
          if (this.#options.terminalReplayError(error) || attempt === 3) throw error;
          this.#options.setStatus(`Submitting · retry ${attempt + 1}`, "loading");
          await this.#delay(reconnectDelay(attempt));
        }
      }
      if (!response) throw new Error("The run could not be created");
      const acceptedRunId = typeof response.data?.id === "string" ? response.data.id.trim() : "";
      if (!acceptedRunId) throw new Error("The host accepted the request without returning a run id");
      // A successful creation response is the durable admission boundary. Let
      // the composer commit its optimistic UI state even if the user detached
      // while the response was in flight; the callback owns its session guard.
      try { onAccepted?.(); }
      catch (error) { this.#options.showStatus(this.#options.errorMessage(error), "error"); }
      if (this.#generation !== generation) return;
      submission?.stop();
      this.#options.activity.bindRun?.(activity, acceptedRunId);
      this.#options.activity.setRun(activity, "Working", startedAt);
      this.#runId = acceptedRunId;
      this.#sessionId = request.sessionId;
      this.#starting = false;
      const preparedEstimate = Number(response.context?.estimatedContextTokens);
      // Every run is prepared from the host's canonical transcript. Re-anchor the local
      // meter on that authoritative request so deleted or regenerated turns cannot leak
      // into the next run through accumulated renderer-only estimates.
      if (Number.isFinite(preparedEstimate) && preparedEstimate >= 0) this.#options.recalibrateEstimate(preparedEstimate);
      if (response.context?.compacted) this.#options.activity.appendContext();
      if (this.#cancelPending) await this.cancel();
      await this.#follow(acceptedRunId, activity, startedAt, generation);
    } catch (error) {
      if (this.#generation !== generation) return;
      if (request.sessionId && this.#options.followSessionRun && this.#options.isActiveRunConflict?.(error)) {
        activity?.remove();
        this.#options.setStatus("Reconnecting", "loading");
        const sessionId = request.sessionId;
        // Reattach after this start has fully unwound and released `active`.
        queueMicrotask(() => this.#options.followSessionRun?.(sessionId));
        return;
      }
      if (activity && this.#options.activity.finishStartup) this.#options.activity.finishStartup(activity, "failed", this.#options.errorMessage(error));
      else activity?.remove();
      this.#options.appendSystem(this.#options.errorMessage(error));
      this.#options.setStatus("Failed", "error");
      if (activity) this.#options.activity.finishWork();
    } finally {
      submission?.stop();
      if (this.#generation === generation) {
        this.#runId = undefined;
        this.#sessionId = undefined;
        this.#starting = false;
        this.#cancelPending = false;
        this.#options.refreshControls();
        this.#options.onIdle?.();
      }
    }
  }

  async cancel(): Promise<void> {
    if (!this.active) return;
    const generation = this.#generation;
    this.#cancelPending = true;
    this.#options.setStatus("Stopping", "loading");
    this.#options.refreshControls();
    const runId = this.#runId;
    if (!runId) return;
    try {
      await this.#options.api(`/api/v1/agent/runs/${runId}`, "DELETE");
    } catch (error) {
      if (this.#generation !== generation || this.#runId !== runId) return;
      this.#cancelPending = false;
      this.#options.showStatus(this.#options.errorMessage(error), "error");
      this.#options.refreshControls();
    }
  }

  /** Insert a message into the running conversation. The host forwards it to the active stream. */
  async steer(text: string): Promise<void> {
    const runId = this.#runId;
    const generation = this.#generation;
    if (!runId) throw new Error("No active run to steer");
    try { await this.#options.api(`/api/v1/agent/runs/${runId}/steer`, "POST", { text }); }
    catch (error) {
      if (this.#generation !== generation || this.#runId !== runId) return;
      throw error;
    }
  }

  async #follow(runId: string, activity: HTMLElement, startedAt: number, generation: number): Promise<void> {
    const sessionId = this.#sessionId;
    const initialRunState = this.#options.runStateForRun?.(runId);
    let reconnectAttempt = 0;
    let recoverableTermination = false;
    let nextEnginePoll = 0;
    let eventStream: AgentEventInbox | undefined;
    let unsubscribeEventStream: (() => void) | undefined;
    const projector = new AgentEventProjector({
      runId,
      startedAt,
      activityRoot: activity,
      messages: this.#options.messages,
      activity: this.#options.activity,
      appendAssistant: this.#options.appendAssistant,
      appendAssistantDelta: this.#options.appendAssistantDelta,
      replaceAssistant: this.#options.replaceAssistant,
      ...(this.#options.loadFinalAssistant ? { loadFinalAssistant: this.#options.loadFinalAssistant } : {}),
      ...(initialRunState ? { initialRunState } : {}),
      appendSystem: this.#options.appendSystem,
      appendChangeSummary: this.#options.appendChangeSummary,
      ...(this.#options.registerGeneratedFile ? { registerGeneratedFile: this.#options.registerGeneratedFile } : {}),
      addTokenEstimate: this.#options.addTokenEstimate,
      setStatus: this.#options.setStatus,
      setEngineState: this.#options.setEngineState,
      updatePlan: this.#options.updatePlan,
      clearPlan: this.#options.clearPlan,
      findApproval: (approvalId) => this.#options.activity.findApproval?.(approvalId),
      findTool: (toolCallId) => this.#options.activity.findTool?.(toolCallId),
      ...(this.#options.onMediaJobSubmitted ? { onMediaJobSubmitted: this.#options.onMediaJobSubmitted } : {}),
      ...(this.#options.applyAssistantPerformance ? { onFinalUsage: this.#options.applyAssistantPerformance } : {}),
      yieldToPaint: () => this.#yieldToPaint(),
      isCurrent: () => this.#generation === generation && (this.#options.isSessionCurrent?.(sessionId) ?? true),
    });
    const connectEventStream = () => {
      if (!this.#options.subscribeAgentEvents) return;
      const inbox = new AgentEventInbox();
      eventStream = inbox;
      unsubscribeEventStream = this.#options.subscribeAgentEvents(
        { runId, after: this.#lastSequence },
        (message) => inbox.push(message),
      );
    };
    connectEventStream();
    try {
      while (!projector.done && this.#runId === runId && this.#generation === generation) {
        let replay: Json;
        if (eventStream) {
          const delivery = await eventStream.next(1_000);
          if (this.#runId !== runId || this.#generation !== generation) break;
          if (delivery.type === "event") {
            replay = { events: [delivery.event] };
            reconnectAttempt = 0;
          } else if (delivery.type === "idle") {
            replay = { events: [] };
          } else {
            unsubscribeEventStream?.();
            unsubscribeEventStream = undefined;
            eventStream = undefined;
            const error = new Error(delivery.type === "error" ? delivery.error : "The agent event stream ended before the run reached a terminal state");
            if (reconnectAttempt >= 12) throw error;
            this.#options.setStatus(`Reconnecting ${reconnectAttempt + 1}`, "loading");
            await this.#delay(reconnectDelay(reconnectAttempt++));
            if (this.#runId !== runId || this.#generation !== generation) break;
            connectEventStream();
            continue;
          }
        } else {
          try {
            replay = await this.#options.api(`/api/v1/agent/runs/${runId}/events?after=${this.#lastSequence}`);
            reconnectAttempt = 0;
          } catch (error) {
            if (this.#runId !== runId || this.#generation !== generation) break;
            if (this.#options.terminalReplayError(error) || reconnectAttempt >= 12) throw error;
            this.#options.setStatus(`Reconnecting ${reconnectAttempt + 1}`, "loading");
            await this.#delay(reconnectDelay(reconnectAttempt++));
            continue;
          }
        }
        if (this.#runId !== runId || this.#generation !== generation) break;
        for (const event of replay.events ?? []) {
          if (this.#runId !== runId || this.#generation !== generation) break;
          this.#lastSequence = Number(event.sequence ?? this.#lastSequence);
          await projector.apply(event);
          if (event.type === "run.interrupted" || event.type === "run.failed") recoverableTermination = true;
          if (this.#runId !== runId || this.#generation !== generation) break;
          if (event.type === "run.queue.updated" && this.#options.queueVisible()) void this.#options.refreshQueue();
        }
        if (!projector.done && !projector.queued && !projector.startupReported && !projector.startupComplete && !projector.hasOpenOutput && (!eventStream || (replay.events?.length ?? 0) === 0) && Date.now() >= nextEnginePoll) {
          nextEnginePoll = Date.now() + 1_000;
          try {
            const management = await this.#options.api("/health");
            if (this.#runId !== runId || this.#generation !== generation) break;
            const state = String(management.engine?.state ?? "");
            this.#options.setEngineState(state || "WORKING");
            if (state === "PREPARING" || state === "LOADING") {
              const label = state === "PREPARING" ? "Preparing model" : "Loading model";
              this.#options.setStatus(label, "loading");
              // Uncorrelated global health must not create a model-load card.
              this.#options.activity.setRun(activity, label, startedAt);
            }
            else if (state === "READY" || state === "BUSY") this.#options.activity.setRun(activity, "Thinking", startedAt);
            else if (state === "FAILED") activity.textContent = `Model failed: ${management.engine?.failureReason ?? "Unknown error"}`;
            else this.#options.activity.setRun(activity, "Working", startedAt);
          } catch {
            if (this.#runId !== runId || this.#generation !== generation) break;
            this.#options.activity.setRun(activity, "Working", startedAt);
          }
        }
        if (!projector.done && !eventStream) await this.#delay(350);
      }
    } finally {
      unsubscribeEventStream?.();
    }
    if (projector.done && this.#runId === runId && this.#generation === generation) {
      // After a host restart the host resumes interrupted runs itself as a new
      // run. Look for it once this follow has released the controller.
      const sessionId = this.#sessionId;
      if (recoverableTermination && sessionId && this.#options.followSessionRun) {
        const follow = this.#options.followSessionRun;
        setTimeout(() => follow(sessionId), 0);
        setTimeout(() => follow(sessionId), 2_000);
      }
      if (recoverableTermination && this.#options.showRecovery) {
        try {
          const response = await this.#options.api(`/api/v1/agent/runs/${runId}`);
          if (this.#runId !== runId || this.#generation !== generation) return;
          if (response.data?.resumable && response.data?.checkpoint) this.#options.showRecovery(response.data);
        } catch {
          // The interruption remains visible; reopening the chat reloads recovery.
        }
      }
      if (this.#runId !== runId || this.#generation !== generation) return;
      // Capability and telemetry refreshes are auxiliary reads. Start them
      // together and release the run immediately; neither may keep terminal
      // UI in its running state or suppress the other when it is slow.
      void Promise.allSettled([
        Promise.resolve().then(() => this.#options.onRunSettled?.()),
        Promise.resolve().then(() => !projector.hasInlineUsage ? this.#options.refreshAssistantPerformance?.(runId) : undefined),
      ]);
    }
  }

  #yieldToPaint(): Promise<void> {
    if (this.#options.yieldToPaint) return this.#options.yieldToPaint();
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => resolve());
      else setTimeout(resolve, 0);
    });
  }

  #delay(milliseconds: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
}

class AgentEventInbox {
  readonly #queue: AgentEventStreamMessage[] = [];
  #waiter: { resolve: (message: AgentEventStreamDelivery) => void; timer: ReturnType<typeof setTimeout> } | undefined;

  push(message: AgentEventStreamMessage): void {
    const waiter = this.#waiter;
    if (!waiter) { this.#queue.push(message); return; }
    this.#waiter = undefined;
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }

  next(timeoutMs: number): Promise<AgentEventStreamDelivery> {
    const queued = this.#queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.#waiter?.resolve === resolve) this.#waiter = undefined;
        resolve({ type: "idle" });
      }, timeoutMs);
      this.#waiter = { resolve, timer };
    });
  }
}
