import { estimateTranscriptContext } from "../../context-estimate.js";
import { TranscriptWindow } from "./transcript-window.js";
import type { MessageAttachment, TranscriptMessageMetadata } from "./conversation-message-feed.js";
import { chatContentDocument, conversationRunState, progressUpdateText, type AgentProgressUpdate, type ConversationRunState } from "@fitz/protocol";
import type { StartupUpdate } from "./startup-timeline.js";

type Json = Record<string, any>;

export interface TranscriptActivity {
  clear(): void;
  appendApproval?(approval: Json): HTMLElement;
  appendWork?(node: HTMLElement, createdAt?: string): void;
  isolateHistory?(render: () => void): void;
  finishWork?(completedAt?: string, boundary?: "completed" | "next-message"): void;
  appendTool(toolName: string, input: unknown, toolCallId: string, running: boolean, createdAt?: string): HTMLElement;
  completeTool(row: HTMLElement, toolName: string, input: unknown, result: unknown, isError: boolean, completedAt?: string): void;
  appendReasoning(running: boolean, createdAt?: string): HTMLElement;
  appendReasoningDelta(row: HTMLElement, text: string): void;
  completeReasoning(row: HTMLElement): void;
  appendContext(label?: string, createdAt?: string): HTMLElement;
  appendRun?(label: string, runId?: string, createdAt?: string): HTMLElement;
  setStartup?(activity: HTMLElement, update: StartupUpdate): void;
  finishStartup?(activity: HTMLElement, status: "completed" | "failed" | "cancelled", detail?: string): void;
}

export interface ConversationTranscriptOptions {
  messages: HTMLElement;
  activity: TranscriptActivity;
  registerGeneratedFile?: (path: string, action: "edited" | "created") => void;
  appendMessage: (role: string, text: string, createdAt?: string, runId?: string, attachments?: readonly MessageAttachment[], metadata?: TranscriptMessageMetadata) => HTMLElement;
  appendCommentary: (text: string, createdAt?: string) => HTMLElement;
  rebuildHistory: (messages: string[]) => void;
  resetPlan?: () => void;
  renderMedia?: (job: Json, artifact?: Json, references?: Json[], failure?: string) => void;
  appendChangeSummary?: (files: Array<{ path: string; action: "edited" | "created" }>) => void;
  loadEarlier?: (beforeSequence: number) => Promise<{ data: Json[]; page?: TranscriptPageState }>;
}

export interface TranscriptPageState { hasEarlier?: boolean; estimatedContextTokens?: number }

/** Restores a persisted transcript into the conversation feed. */
export class ConversationTranscript {
  readonly #options: ConversationTranscriptOptions;
  readonly #runSequences = new Map<string, number>();
  readonly #runStates = new Map<string, ConversationRunState>();
  readonly #window = new TranscriptWindow();
  #hasServerHistory = false;
  #estimatedContextTokens: number | undefined;
  #generation = 0;
  #loadingEarlierGeneration: number | undefined;

  constructor(options: ConversationTranscriptOptions) {
    this.#options = options;
    // Older transcript pages are an implementation detail, not a chat event.
    // Pull them in when the user reaches the top instead of inserting a
    // "Show earlier events" control into the conversation.
    this.#options.messages.addEventListener("scroll", () => {
      if (this.#options.messages.scrollTop <= 64) void this.#expandEarlier();
    }, { passive: true });
  }

  restore(entries: Json[], page: TranscriptPageState = {}): number {
    this.#generation += 1;
    this.#loadingEarlierGeneration = undefined;
    this.#runSequences.clear();
    this.#runStates.clear();
    this.#hasServerHistory = page.hasEarlier === true;
    this.#estimatedContextTokens = Number.isFinite(Number(page.estimatedContextTokens)) ? Number(page.estimatedContextTokens) : undefined;
    this.#recordSequences(entries);
    this.#recordRunStates(entries);
    this.#render(this.#window.reset(entries));
    this.#rebuildHistory();
    return this.#estimatedContextTokens ?? estimateTranscriptContext(entries);
  }

  #render(entries: readonly Json[]): void {
    this.#options.messages.replaceChildren(); this.#options.activity.clear(); this.#options.resetPlan?.();
    const tools = new Map<string, { row: HTMLElement; toolName: string; input: unknown }>();
    const planToolCalls = new Set<string>();
    for (const entry of entries) {
      this.#restoreEntry(entry, tools, planToolCalls);
    }
    this.#finishRestoredWork(entries);
  }

  #finishRestoredWork(entries: readonly Json[]): void {
    const lastRun = [...entries].reverse().find(entry => typeof entry.content?.runId === "string")?.content?.runId;
    const completedAt = lastRun ? this.#runStates.get(lastRun)?.completedAt : undefined;
    if (completedAt) this.#options.activity.finishWork?.(completedAt);
  }

  eventSequenceForRun(runId: string): number { return this.#runSequences.get(runId) ?? 0; }
  runStateForRun(runId: string): ConversationRunState | undefined { return this.#runStates.get(runId); }

  /** Removes a discarded branch from the given transcript sequence onward. */
  truncateFrom(sequence: number): void {
    if (!Number.isFinite(sequence)) return;
    this.#window.truncateFrom(sequence);
    this.#runSequences.clear();
    this.#runStates.clear();
    this.#recordSequences(this.#window.entries);
    this.#recordRunStates(this.#window.entries);
    this.#rebuildHistory();
  }

  async #expandEarlier(): Promise<void> {
    const generation = this.#generation;
    if (this.#loadingEarlierGeneration === generation || (this.#window.hiddenCount === 0 && !this.#hasServerHistory)) return;
    this.#loadingEarlierGeneration = generation;
    try {
      if (this.#window.hiddenCount > 0) {
        const previousLength = this.#window.visible.length;
        const expanded = this.#window.expand();
        this.#prepend(expanded.slice(0, Math.max(0, expanded.length - previousLength)));
      } else if (this.#hasServerHistory && this.#options.loadEarlier && this.#window.oldestSequence !== undefined) {
        const response = await this.#options.loadEarlier(this.#window.oldestSequence);
        if (generation !== this.#generation) return;
        this.#hasServerHistory = response.page?.hasEarlier === true;
        this.#recordSequences(response.data);
        this.#recordRunStates(response.data);
        this.#window.prepend(response.data);
        this.#prepend(response.data);
      }
      if (generation !== this.#generation) return;
      this.#rebuildHistory();
    } catch { /* Keep the current bounded page; the next top scroll retries. */ }
    finally {
      if (this.#loadingEarlierGeneration === generation) this.#loadingEarlierGeneration = undefined;
    }
  }

  /** Restores only the newly revealed prefix. Existing nodes stay connected so
   * live projectors, message actions, media cards, and later turns retain their
   * identity and event listeners. */
  #prepend(entries: readonly Json[]): void {
    if (entries.length === 0) return;
    // Measure at insertion time. A server page can arrive while live output is
    // still growing at the bottom or after the user has moved the viewport.
    const oldHeight = this.#options.messages.scrollHeight;
    const oldTop = this.#options.messages.scrollTop;
    const existing = new Set(this.#options.messages.childNodes);
    const anchor = this.#options.messages.firstChild;
    const render = () => {
      const tools = new Map<string, { row: HTMLElement; toolName: string; input: unknown }>();
      const planToolCalls = new Set<string>();
      for (const entry of entries) this.#restoreEntry(entry, tools, planToolCalls);
    };
    if (this.#options.activity.isolateHistory) this.#options.activity.isolateHistory(render);
    else render();
    const fragment = document.createDocumentFragment();
    for (const node of [...this.#options.messages.childNodes]) {
      if (!existing.has(node)) fragment.append(node);
    }
    this.#options.messages.insertBefore(fragment, anchor);
    this.#options.messages.scrollTop = oldTop + this.#options.messages.scrollHeight - oldHeight;
  }

  #recordSequences(entries: readonly Json[]): void {
    for (const entry of entries) {
      const state = entry.kind === "startup" ? conversationRunState(entry.content) : undefined;
      const runId = state?.runId ?? (typeof entry.content?.runId === "string" ? entry.content.runId : undefined);
      const eventSequence = Number(state?.eventSequence ?? entry.content?.eventSequence);
      if (runId && Number.isFinite(eventSequence)) this.#runSequences.set(runId, Math.max(this.#runSequences.get(runId) ?? 0, eventSequence));
    }
  }

  #recordRunStates(entries: readonly Json[]): void {
    for (const entry of entries) {
      if (entry.kind !== "startup") continue;
      const state = conversationRunState(entry.content);
      if (state) this.#runStates.set(state.runId, state);
    }
  }

  #rebuildHistory(): void {
    this.#options.rebuildHistory(this.#window.visible
      .filter((entry) => entry.kind === "message" && entry.role === "user" && typeof entry.content?.text === "string" && entry.content.text.length > 0)
      .map((entry) => entry.content.text as string));
  }

  #restoreEntry(entry: Json, tools: Map<string, { row: HTMLElement; toolName: string; input: unknown }>, planToolCalls: Set<string>): void {
    if (entry.kind === "media-job") { if (entry.content?.job) this.#options.renderMedia?.(entry.content.job, entry.content.artifact, entry.content.references, entry.content.failure); return; }
    if (entry.kind === "approval") { if (entry.content?.approval) this.#options.activity.appendApproval?.(entry.content.approval); return; }
    // Durable plan references are metadata. The session controller restores the
    // current plan into the composer; transcript replay must not duplicate Tasks.
    if (entry.kind === "plan") return;
    if (entry.kind === "change-summary") { this.#options.appendChangeSummary?.(entry.content?.files ?? []); return; }
    if (entry.kind === "message" && entry.role === "assistant" && entry.content?.streaming === true) {
      const row = this.#options.appendMessage("assistant", String(entry.content.text ?? ""), entry.createdAt, entry.content.runId);
      row.dataset.streamRun = String(entry.content.runId); row.dataset.streamKind = "message"; row.dataset.streamText = String(entry.content.text ?? "");
      return;
    }
    if (entry.kind === "message") {
      const text = String(entry.content?.text ?? "");
      if (entry.role === "assistant" && entry.content?.phase === "commentary") this.#options.appendCommentary(text, entry.createdAt);
      else {
        const runId = typeof entry.content?.runId === "string" ? entry.content.runId : undefined;
        const completedAt = runId ? this.#runStates.get(runId)?.completedAt : undefined;
        this.#options.activity.finishWork?.(completedAt ?? entry.createdAt, entry.role === "user" ? "next-message" : "completed");
        const attachments = Array.isArray(entry.content?.attachments) ? entry.content.attachments as MessageAttachment[] : [];
        const document = entry.role === "assistant" ? chatContentDocument(entry.content ?? {}) : undefined;
        const metadata: TranscriptMessageMetadata = {
          ...(typeof entry.id === "string" ? { id: entry.id } : {}),
          ...(Number.isFinite(Number(entry.sequence)) ? { sequence: Number(entry.sequence) } : {}),
          ...(typeof entry.content?.requestId === "string" && entry.content.requestId ? { requestId: entry.content.requestId } : {}),
          ...(document ? { document } : {}),
        };
        const hasMetadata = Object.keys(metadata).length > 0;
        if (attachments.length) {
          if (hasMetadata) this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt, runId, attachments, metadata);
          else this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt, runId, attachments);
        } else if (runId) {
          if (hasMetadata) this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt, runId, undefined, metadata);
          else this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt, runId);
        } else if (hasMetadata) this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt, undefined, undefined, metadata);
        else this.#options.appendMessage(entry.role ?? "system", text, entry.createdAt);
      }
      return;
    }
    if (entry.kind === "tool-call") {
      const toolCallId = String(entry.content?.toolCallId ?? entry.id);
      const toolName = String(entry.content?.toolName ?? "tool");
      const input = entry.content?.input;
      if (toolName === "agent_plan") { planToolCalls.add(toolCallId); return; }
      tools.set(toolCallId, { row: this.#options.activity.appendTool(toolName, input, toolCallId, true, entry.createdAt), toolName, input });
      return;
    }
    if (entry.kind === "tool-result") {
      const toolCallId = String(entry.content?.toolCallId ?? entry.id);
      const existing = tools.get(toolCallId);
      const toolName = planToolCalls.has(toolCallId) ? "agent_plan" : existing?.toolName ?? String(entry.content?.toolName ?? "tool");
      if (toolName === "agent_plan") {
        planToolCalls.delete(toolCallId);
        return;
      }
      const input = existing?.input ?? entry.content?.input;
      const row = existing?.row ?? this.#options.activity.appendTool(toolName, undefined, toolCallId, true, entry.createdAt);
      this.#options.activity.completeTool(row, toolName, input, entry.content?.result, Boolean(entry.content?.isError), entry.createdAt);
      const generatedPath = input && typeof input === "object" ? (input as Record<string, unknown>).path : undefined;
      if (!entry.content?.isError && (toolName === "write" || toolName === "edit") && typeof generatedPath === "string") {
        this.#options.registerGeneratedFile?.(generatedPath, toolName === "write" ? "created" : "edited");
      }
      return;
    }
    if (entry.kind === "reasoning") {
      const row = this.#options.activity.appendReasoning(entry.content?.streaming === true, entry.createdAt);
      this.#options.activity.appendReasoningDelta(row, String(entry.content?.text ?? ""));
      if (entry.content?.streaming === true) { row.dataset.streamRun = String(entry.content.runId); row.dataset.streamKind = "reasoning"; }
      else this.#options.activity.completeReasoning(row);
      return;
    }
    if (entry.kind === "startup") {
      if (!this.#options.activity.appendRun) return;
      const state = conversationRunState(entry.content);
      const runId = state?.runId ?? (typeof entry.content?.runId === "string" ? entry.content.runId : undefined);
      const startup = state?.startup ?? entry.content;
      const row = this.#options.activity.appendRun("Preparing response", runId, state?.startedAt ?? entry.createdAt);
      const phase = startup?.phase === "prompt" || startup?.phase === "first-token" ? startup.phase : "engine";
      this.#options.activity.setStartup?.(row, {
        phase,
        steps: Array.isArray(startup?.steps) ? startup.steps : [],
        ...(typeof startup?.loadId === "string" ? { loadId: startup.loadId } : {}),
        ...(startup?.progress && typeof startup.progress === "object" ? { progress: startup.progress } : {}),
      });
      const status = startup?.status;
      if (status === "completed" || status === "failed" || status === "cancelled") {
        this.#options.activity.finishStartup?.(row, status, typeof startup?.detail === "string" ? startup.detail : undefined);
      }
      return;
    }
    if (entry.kind === "run-notice") {
      if (entry.content?.type === "progress") {
        const row = this.#options.activity.appendReasoning(false, entry.createdAt);
        this.#options.activity.appendReasoningDelta(row, progressUpdateText(entry.content as AgentProgressUpdate));
        this.#options.activity.completeReasoning(row);
        return;
      }
      const message = entry.content?.type === "retry"
        ? `Retry ${Number(entry.content?.attempt ?? 2)}: ${String(entry.content?.reason ?? "The request was submitted again.")}`
        : String(entry.content?.error ?? "The task failed.");
      this.#options.appendMessage("system", message, entry.createdAt);
      return;
    }
    if (entry.kind === "compaction") this.#options.activity.appendContext(entry.content?.manual === true ? "Context compacted" : "Context automatically compacted", entry.createdAt);
  }
}
