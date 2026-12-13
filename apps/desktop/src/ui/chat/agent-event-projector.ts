import { mediaJobIdFromToolResult } from "./media-job-tracker.js";
import { scrollToLatestIfFollowing } from "./conversation-scroll.js";
import { advanceConversationRunState, initialConversationRunState, progressUpdateText, type AgentProgressUpdate, type AgentEventType, type ConversationRunState, type EngineStartupProgress, type RequestUsageRecord } from "@fitz/protocol";
import type { StartupUpdate } from "./startup-timeline.js";

export type Json = Record<string, any>;

export interface AgentRunActivity {
  appendRun(label: string, runId?: string, createdAt?: string): HTMLElement;
  bindRun?(activity: HTMLElement, runId: string): void;
  setRun(activity: HTMLElement, label: string, startedAt: number, progress?: EngineStartupProgress): void;
  setStartup?(activity: HTMLElement, update: StartupUpdate): void;
  finishStartup?(activity: HTMLElement, status: "completed" | "failed" | "cancelled", detail?: string): void;
  appendContext(label?: string): HTMLElement;
  markAssistantAsCommentary(content: HTMLElement): void;
  appendReasoning(running: boolean, createdAt?: string): HTMLElement;
  appendReasoningDelta(row: HTMLElement, text: string): void;
  completeReasoning(row: HTMLElement): void;
  appendApproval(approval: Json): HTMLElement;
  resolveApproval(row: HTMLElement, decision: "approved" | "denied"): void;
  findApproval?(approvalId: string): HTMLElement | undefined;
  appendTool(toolName: string, input: unknown, toolCallId: string, running: boolean, createdAt?: string): HTMLElement;
  completeTool(row: HTMLElement, toolName: string, input: unknown, result: unknown, isError: boolean, completedAt?: string): void;
  findTool?(toolCallId: string): { row: HTMLElement; toolName: string; input: unknown } | undefined;
  finishWork(completedAt?: string): void;
}

export interface AgentEventProjectorOptions {
  runId: string;
  startedAt: number;
  activityRoot: HTMLElement;
  messages: HTMLElement;
  activity: AgentRunActivity;
  initialRunState?: ConversationRunState;
  appendAssistant: (runId: string, createdAt?: string, requestId?: string) => HTMLElement;
  appendAssistantDelta: (target: HTMLElement, delta: string) => void;
  replaceAssistant: (target: HTMLElement, text: string) => void;
  loadFinalAssistant?: (runId: string) => Promise<{ text: string; createdAt?: string; requestId?: string } | undefined>;
  appendSystem: (message: string) => void;
  appendChangeSummary: (files: Array<{ path: string; action: "edited" | "created" }>) => void;
  registerGeneratedFile?: (path: string, action: "edited" | "created") => void;
  addTokenEstimate: (text: string) => void;
  setStatus: (label: string, state: string) => void;
  setEngineState: (state: string) => void;
  updatePlan: (result: unknown) => void;
  clearPlan: () => void;
  findApproval: (approvalId: string) => HTMLElement | undefined;
  findTool: (toolCallId: string) => { row: HTMLElement; toolName: string; input: unknown } | undefined;
  onMediaJobSubmitted?: (jobId: string, toolName: string) => void;
  onFinalUsage?: (runId: string, usage: RequestUsageRecord) => void;
  yieldToPaint: () => Promise<void>;
  /** False after the user leaves the conversation or another run replaces this projection. */
  isCurrent?: () => boolean;
}

type ToolState = { row: HTMLElement; toolName: string; input: unknown };

/**
 * Projects normalized durable agent events into the chat view.
 *
 * This is deliberately independent of the event transport. A run can be
 * replayed from SQLite, delivered by SSE, or resumed after reconnecting; all
 * of those paths feed the same stateful projection here.
 */
export class AgentEventProjector {
  readonly #options: AgentEventProjectorOptions;
  #assistant: HTMLElement | undefined;
  #assistantText = "";
  #reasoning: HTMLElement | undefined;
  readonly #tools = new Map<string, ToolState>();
  readonly #planToolCalls = new Set<string>();
  readonly #approvals = new Map<string, HTMLElement>();
  readonly #changedFiles = new Map<string, "edited" | "created">();
  #done = false;
  #mediaHandedOff = false;
  #inlineUsageHandled = false;
  #startupCompletionRendered = false;
  #startupReported = false;
  #runState: ConversationRunState;

  constructor(options: AgentEventProjectorOptions) {
    this.#options = options;
    this.#runState = options.initialRunState?.runId === options.runId
      ? options.initialRunState
      : initialConversationRunState(options.runId, new Date(options.startedAt).toISOString());
    for (const row of options.messages.querySelectorAll<HTMLElement>("[data-stream-run]")) {
      if (row.dataset.streamRun !== options.runId) continue;
      if (row.dataset.streamKind === "message") { this.#assistant = row; this.#assistantText = row.dataset.streamText ?? ""; }
      if (row.dataset.streamKind === "reasoning") this.#reasoning = row;
    }
    this.#startupCompletionRendered = this.#runState.startup.status !== "running";
    this.#startupReported = this.#runState.eventSequence > 0 || this.#runState.startup.steps.length > 0 || this.#runState.startup.phase !== "engine";
  }

  get done(): boolean { return this.#done; }
  get queued(): boolean { return this.#runState.status === "queued"; }
  get hasOpenOutput(): boolean { return Boolean(this.#assistant || this.#reasoning); }
  get mediaHandedOff(): boolean { return this.#mediaHandedOff; }
  get hasInlineUsage(): boolean { return this.#inlineUsageHandled; }
  get startupReported(): boolean { return this.#startupReported; }
  get startupComplete(): boolean { return this.#runState.startup.status !== "running"; }

  async apply(event: Json): Promise<void> {
    if (this.#done || this.#options.isCurrent?.() === false) return;
    if (Number.isSafeInteger(event.sequence) && event.sequence <= this.#runState.eventSequence) return;
    const startupWasRunning = !this.startupComplete;
    this.#advanceRunState(event);
    const newModelLoad = !startupWasRunning && !this.startupComplete;
    if (newModelLoad) this.#startupCompletionRendered = false;
    const data = event.data as Json | undefined;
    if (event.type === "model.request.updated" && !this.startupComplete) {
      this.#startupReported = true;
      if (data?.status === "queued") this.#options.activity.setRun(this.#options.activityRoot, `Queued for model execution · ${Math.max(1, Number(data.position ?? 1))}`, this.#options.startedAt);
    }
    if (event.type === "model.startup.updated" && (startupWasRunning || newModelLoad)) {
      this.#startupReported = true;
      this.#options.activity.setStartup?.(this.#options.activityRoot, {
        phase: this.#runState.startup.phase,
        steps: this.#runState.startup.steps,
        ...(this.#runState.startup.loadId ? { loadId: this.#runState.startup.loadId } : {}),
        ...(this.#runState.startup.progress ? { progress: this.#runState.startup.progress } : {}),
      });
      if (this.#runState.startup.status === "completed") this.#finishStartup();
    }
    if (event.type === "run.queue.updated") this.#queueUpdated(data);
    if (event.type === "run.retry") this.#options.appendSystem(`Retry ${Number(data?.attempt ?? 2)}: ${String(data?.reason ?? "The request is being submitted again.")}`);
    if (event.type === "run.started") this.#runStarted();
    if (event.type === "run.progress") {
      this.#completeReasoning();
      const update = data as AgentProgressUpdate;
      this.#options.setStatus(update.verdict === "checking" ? "Checking progress" : update.verdict === "wrap_up" ? "Wrapping up" : "Working", "active");
      if (update.verdict !== "checking") {
        const row = this.#options.activity.appendReasoning(false, event.timestamp);
        this.#options.activity.appendReasoningDelta(row, progressUpdateText(update));
        this.#options.activity.completeReasoning(row);
      }
    }
    if (event.type === "assistant.delta") this.#assistantDelta(event);
    if (event.type === "reasoning.delta") await this.#reasoningDelta(event);
    if (event.type === "reasoning.completed") this.#completeReasoning();
    if (event.type === "user.steer") this.#steerDelivered();
    if (event.type === "tool.approval.requested") this.#approvalRequested(data);
    if (event.type === "tool.approval.resolved") this.#approvalResolved(data);
    if (event.type === "tool.started") this.#toolStarted(event, data);
    if (event.type === "tool.completed") await this.#toolCompleted(event, data);
    if (isTerminalEvent(event.type)) this.#runFinished(event, data);
  }

  #queueUpdated(data: Json | undefined): void {
    if (!this.queued) return;
    const position = Math.max(1, Number(data?.position ?? 1));
    this.#options.setStatus(`Queued ${position}`, "loading");
    this.#options.setEngineState("QUEUED");
    this.#options.activity.setRun(this.#options.activityRoot, position === 1 ? "Queued · next" : `Queued · ${position - 1} ahead`, this.#options.startedAt);
  }

  #runStarted(): void {
    this.#options.setStatus("Working", "active");
    this.#options.setEngineState("WORKING");
    if (!this.#startupReported) this.#options.activity.setRun(this.#options.activityRoot, "Working", this.#options.startedAt);
  }

  #assistantDelta(event: Json): void {
    if (!event.data?.text) return;
    if (!this.#assistant) {
      this.#finishStartup();
      this.#assistant = this.#options.appendAssistant(
        this.#options.runId,
        typeof event.timestamp === "string" ? event.timestamp : undefined,
        typeof event.data?.requestId === "string" ? event.data.requestId : undefined,
      );
    }
    const delta = String(event.data?.text ?? "");
    this.#options.appendAssistantDelta(this.#assistant, delta);
    this.#assistantText += delta;
    this.#options.addTokenEstimate(delta);
    scrollToLatestIfFollowing(this.#options.messages);
  }

  async #reasoningDelta(event: Json): Promise<void> {
    // Provider-native reasoning streams as visible prose between tool bursts.
    // It remains outside the assistant bubble and is never re-sent as context.
    const delta = String(event.data?.text ?? "");
    if (!delta) return;
    if (!this.#reasoning) {
      this.#finishStartup();
      this.#reasoning = this.#options.activity.appendReasoning(true, typeof event.timestamp === "string" ? event.timestamp : undefined);
    }
    this.#options.activity.appendReasoningDelta(this.#reasoning, delta);
    this.#options.addTokenEstimate(delta);
    await this.#options.yieldToPaint();
  }

  #completeReasoning(): void {
    if (!this.#reasoning) return;
    this.#options.activity.completeReasoning(this.#reasoning);
    this.#reasoning = undefined;
  }

  #steerDelivered(): void {
    // A steering message starts a fresh assistant bubble instead of merging
    // the next answer into the previous turn's text.
    this.#assistant = undefined;
    this.#assistantText = "";
  }

  #approvalRequested(data: Json | undefined): void {
    const approvalId = String(data?.approvalId ?? "");
    this.#finishStartup();
    if (this.#assistant) {
      this.#options.activity.markAssistantAsCommentary(this.#assistant);
      this.#assistant = undefined;
      this.#assistantText = "";
    }
    this.#completeReasoning();
    // Pending approvals are also restored separately before event replay.
    // Keep one actionable card and resolve that same card when work continues.
    const approval = this.#approvals.get(approvalId) ?? this.#options.findApproval(approvalId) ?? this.#options.activity.appendApproval({
      id: approvalId,
      toolName: String(data?.toolName ?? "tool"),
      request: data?.input ?? {},
      status: "pending",
    });
    this.#approvals.set(approvalId, approval);
    this.#options.setStatus("Waiting for approval", "active");
    this.#options.setEngineState("WAITING");
  }

  #approvalResolved(data: Json | undefined): void {
    const approvalId = String(data?.approvalId ?? "");
    const decision = data?.decision === "approved" ? "approved" : "denied";
    const approval = this.#approvals.get(approvalId) ?? this.#options.findApproval(approvalId);
    if (approval) this.#options.activity.resolveApproval(approval, decision);
    this.#options.setStatus("Working", "active");
    this.#options.setEngineState("WORKING");
  }

  #toolStarted(event: Json, data: Json | undefined): void {
    const toolName = String(data?.toolName ?? "tool");
    const toolCallId = String(data?.toolCallId ?? `${toolName}-${event.sequence}`);
    const input = data?.input;
    this.#finishStartup();
    if (this.#assistant) {
      this.#options.activity.markAssistantAsCommentary(this.#assistant);
      this.#assistant = undefined;
      this.#assistantText = "";
    }
    this.#completeReasoning();
    this.#options.addTokenEstimate(stringifyForEstimate(input));
    if (toolName === "agent_plan") {
      this.#planToolCalls.add(toolCallId);
      this.#options.setStatus("Updating tasks", "active");
      this.#options.setEngineState("WORKING");
      return;
    }
    this.#tools.set(toolCallId, {
      row: this.#options.activity.appendTool(toolName, input, toolCallId, true, typeof event.timestamp === "string" ? event.timestamp : undefined),
      toolName,
      input,
    });
    this.#options.setStatus(`Running ${toolName}`, "active");
    this.#options.setEngineState(toolName.toUpperCase());
  }

  async #toolCompleted(event: Json, data: Json | undefined): Promise<void> {
    const toolCallId = String(data?.toolCallId ?? "");
    let existing = this.#tools.get(toolCallId);
    const completedToolName = this.#planToolCalls.has(toolCallId) ? "agent_plan" : existing?.toolName ?? String(data?.toolName ?? "tool");
    if (completedToolName === "agent_plan") {
      this.#planToolCalls.delete(toolCallId);
      this.#options.updatePlan(data?.result);
      this.#options.addTokenEstimate(stringifyForEstimate(data?.result));
      this.#options.setStatus("Working", "active");
      this.#options.setEngineState("WORKING");
      return;
    }
    if (!existing) existing = this.#options.findTool(toolCallId);
    if (existing) this.#options.activity.completeTool(existing.row, existing.toolName, existing.input, data?.result, Boolean(data?.isError), typeof event.timestamp === "string" ? event.timestamp : undefined);
    this.#options.addTokenEstimate(stringifyForEstimate(data?.result));
    const mediaJobId = mediaJobIdFromToolResult(data?.result);
    if (mediaJobId) {
      this.#mediaHandedOff = true;
      this.#options.onMediaJobSubmitted?.(mediaJobId, existing?.toolName ?? String(data?.toolName ?? "generate_video"));
    }
    if (existing && (existing.toolName === "write" || existing.toolName === "edit") && !Boolean(data?.isError)) {
      const input = existing.input;
      if (input && typeof input === "object" && "path" in input && typeof input.path === "string") {
        const action = existing.toolName === "write" ? "created" : "edited";
        this.#changedFiles.set(input.path, action);
        this.#options.registerGeneratedFile?.(input.path, action);
      }
    }
    this.#options.setStatus("Working", "active");
    this.#options.setEngineState("WORKING");
  }

  #runFinished(event: Json, data: Json | undefined): void {
    this.#done = true;
    this.#completeReasoning();
    const success = event.type === "run.completed";
    if (success && this.#options.onFinalUsage && isCompletedUsage(data?.usage, this.#options.runId)) {
      try {
        this.#options.onFinalUsage(this.#options.runId, data.usage);
        this.#inlineUsageHandled = true;
      } catch { /* Telemetry must not block terminal run state. */ }
    }
    this.#options.setStatus(success ? "Ready" : event.type.slice(4), success ? "idle" : "error");
    this.#options.setEngineState(success || event.type === "run.cancelled" ? "READY" : event.type.slice(4).toUpperCase());
    if (!this.#startupCompletionRendered) {
      if (this.#options.activity.finishStartup) this.#options.activity.finishStartup(this.#options.activityRoot, this.#runState.startup.status === "cancelled" ? "cancelled" : "failed", this.#runState.startup.detail);
      else this.#options.activityRoot.remove();
    }
    if (!success && data?.error && event.type !== "run.cancelled") {
      const error = String(data.error);
      this.#options.appendSystem(error === "host_restarted"
        ? "The host restarted before this reply finished."
        : error === "host_shutdown" ? "The host shut down before this reply finished." : error);
    }
    // A media tool ends Pi's turn after durable submission; its tracker owns
    // the eventual work disclosure and final answer.
    const changedFiles = Array.isArray(data?.changedFiles) ? data.changedFiles : [...this.#changedFiles.entries()].map(([path, action]) => ({ path, action }));
    if (success && changedFiles.length) this.#options.appendChangeSummary(changedFiles);
    if (!this.#mediaHandedOff) this.#options.activity.finishWork(this.#runState.completedAt ?? (typeof event.timestamp === "string" ? event.timestamp : undefined));
    if (data?.plan) this.#options.updatePlan({ details: { plan: data.plan } });
    this.#options.clearPlan();
    if (!success || this.#mediaHandedOff) return;

    // Durable transcript reconciliation is a repair path, not part of the
    // terminal run boundary. A slow transcript read must not leave the
    // composer, sidebar, or telemetry pipeline stuck in their running state.
    if (this.#options.loadFinalAssistant) {
      void this.#reconcileFinalAssistant().then(() => {
        if (this.#options.isCurrent?.() === false || this.#assistant) return;
        this.#options.appendSystem("The model completed without returning a response.");
      });
    } else if (!this.#assistant) {
      this.#options.appendSystem("The model completed without returning a response.");
    }
  }

  async #reconcileFinalAssistant(): Promise<void> {
    try {
      const recovered = await this.#options.loadFinalAssistant?.(this.#options.runId);
      if (this.#options.isCurrent?.() === false) return;
      if (!recovered?.text) return;
      if (!this.#assistant) {
        this.#assistant = this.#options.appendAssistant(this.#options.runId, recovered.createdAt, recovered.requestId);
        this.#options.appendAssistantDelta(this.#assistant, recovered.text);
        this.#options.addTokenEstimate(recovered.text);
      } else if (this.#assistantText !== recovered.text) {
        this.#options.replaceAssistant(this.#assistant, recovered.text);
      }
      this.#assistantText = recovered.text;
    } catch {
      // Keep the streamed answer if transcript reconciliation is temporarily offline.
    }
  }

  #finishStartup(): void {
    if (this.#startupCompletionRendered) return;
    this.#startupCompletionRendered = true;
    if (this.#options.activity.finishStartup) this.#options.activity.finishStartup(this.#options.activityRoot, "completed");
    else this.#options.activityRoot.remove();
  }

  #advanceRunState(event: Json): void {
    const type = String(event.type ?? "") as AgentEventType;
    const sequence = Number(event.sequence);
    const timestamp = typeof event.timestamp === "string" ? event.timestamp : this.#runState.updatedAt;
    this.#runState = advanceConversationRunState(this.#runState, {
      runId: this.#options.runId,
      sequence: Number.isSafeInteger(sequence) ? sequence : this.#runState.eventSequence,
      timestamp,
      type,
      data: event.data && typeof event.data === "object" ? event.data : {},
    });
  }
}

function isTerminalEvent(type: string): boolean {
  return type === "run.completed" || type === "run.failed" || type === "run.cancelled" || type === "run.interrupted";
}

function isCompletedUsage(value: unknown, runId: string): value is RequestUsageRecord {
  if (!value || typeof value !== "object") return false;
  const usage = value as Partial<RequestUsageRecord>;
  return typeof usage.id === "string" && usage.id.length > 0
    && usage.kind === "chat" && usage.status === "completed" && usage.runId === runId;
}

/** Text form of a tool input/result for context estimation; structured payloads become JSON. */
function stringifyForEstimate(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  try { return JSON.stringify(value); } catch { return String(value); }
}
