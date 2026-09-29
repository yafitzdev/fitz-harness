import type { ChatMessage } from "./openai.js";
import type { EngineStartupProgress, EngineStartupStep } from "./domain.js";

export const AGENT_PROTOCOL_VERSION = "1" as const;
export type AgentRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
export type ToolAccessMode = "full" | "ask" | "read-only";
/** User-selected work depth. `normal` is retained as the wire value for the
 * user-facing Medium tier so existing sessions and clients remain compatible. */
export type AgentEffort = "light" | "normal" | "high";

export interface AgentProgressUpdate {
  step: number;
  verdict: "checking" | "continue" | "wrap_up" | "unavailable";
  source: "judge" | "step_limit";
  reason: string;
  evidenceSteps: number[];
}

export function progressUpdateText(update: AgentProgressUpdate): string {
  const label = update.verdict === "checking" ? "Progress check"
    : update.verdict === "continue" ? "Progress check: continuing"
    : update.verdict === "unavailable" ? "Progress check unavailable"
    : update.source === "step_limit" ? "Execution limit reached: wrapping up" : "Progress check: wrapping up";
  return `${label} · step ${update.step}. ${update.reason}`;
}

/** System-owned, versioned dispatch behavior. Recipes configure anonymous
 * worker capacity; the orchestrator selects one of these roles per dispatch. */
export interface SubagentRoleDefinition {
  id: string;
  version: number;
  displayName: string;
  dispatchDescription: string;
  systemInstructions: string;
  accessMode: Exclude<ToolAccessMode, "ask">;
  toolCallBudget: number;
  maxOutputTokens: number;
  outputContract: string;
  enabled: boolean;
}

export type SubagentRoleSnapshot = Omit<SubagentRoleDefinition, "enabled">;

/** Internal correlation for a delegated run. Child runs are deliberately
 * isolated from the parent conversation and cannot delegate recursively. */
export interface AgentDelegation {
  role: SubagentRoleSnapshot;
  parentRunId: string;
  planItemId?: string;
}

export type AgentPlanStatus = "active" | "ready_for_answer" | "completed";
export type AgentPlanItemStatus = "pending" | "running" | "completed" | "failed";
export type AgentPlanItemOwner = "main" | "worker";
export interface AgentPlanItem {
  id: string;
  task: string;
  dependencies: string[];
  owner: AgentPlanItemOwner;
  workerEligible: boolean;
  required: boolean;
  status: AgentPlanItemStatus;
  attempts: number;
  workerRunId?: string;
  result?: string;
  error?: string;
}
/** Durable, revisable execution gameplan owned by one root agent run. */
export interface AgentRunPlan {
  runId: string;
  revision: number;
  status: AgentPlanStatus;
  items: AgentPlanItem[];
  /** Explicit user-requested/system-required worker launches that must be
   * durably assigned before the plan may complete. */
  requiredWorkerRoutes?: Array<"default" | "fast" | "smart">;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export type AgentResumeSafety = "safe" | "review-required";
export interface AgentCheckpointTool {
  toolCallId: string;
  toolName: string;
  input?: unknown;
  isError?: boolean;
}
export interface AgentRunCheckpoint {
  sequence: number;
  phase: "queued" | "running" | "waiting-approval" | "completed" | "failed" | "cancelled" | "interrupted";
  completedTools: AgentCheckpointTool[];
  inFlightTools: AgentCheckpointTool[];
  pendingApprovalIds: string[];
  resumeSafety: AgentResumeSafety;
  updatedAt: string;
}

export interface AgentAttachmentReference { artifactId: string }
/** Ephemeral, per-run capability for inspecting the browser surface visible in
 * the desktop. The bearer token is deliberately never persisted with a run. */
export interface BrowserAgentContext { endpoint: string; token: string; url: string; title: string }
export interface AgentRunRequest { model: string; messages: ChatMessage[]; attachments?: AgentAttachmentReference[]; effort?: AgentEffort; maxTokens?: number; temperature?: number; sessionId?: string; accessMode?: ToolAccessMode; clientRequestId?: string; clientRetryCount?: number; delegation?: AgentDelegation; browserContext?: BrowserAgentContext; /** Client intent adopted by the host before agent admission. */ executionIntentId?: string; /** Internal reservation token forwarded to the first model request. */ intentReservationId?: string }
export interface AgentRunRecord { id: string; routeId: string; status: AgentRunStatus; createdAt: string; updatedAt: string; lastSequence: number; ownerUserId?: string; ownerDeviceId?: string; sessionId?: string; error?: string; resumeOfRunId?: string; resumable?: boolean; checkpoint?: AgentRunCheckpoint }
export interface AgentQueueItem { runId: string; routeId: string; status: "running" | "queued"; position: number; depth: number; createdAt: string; ownerUserId?: string; sessionId?: string; sessionTitle?: string; projectName?: string }
export type AgentEventType = "run.created" | "run.queue.updated" | "run.retry" | "run.started" | "run.progress" | "model.request.updated" | "model.startup.updated" | "prompt.provenance" | "assistant.delta" | "assistant.completed" | "reasoning.delta" | "reasoning.completed" | "user.steer" | "tool.approval.requested" | "tool.approval.resolved" | "tool.started" | "tool.completed" | "run.completed" | "run.failed" | "run.cancelled" | "run.interrupted";
export interface AgentEventEnvelope { protocolVersion: typeof AGENT_PROTOCOL_VERSION; runId: string; sequence: number; timestamp: string; type: AgentEventType; data: Readonly<Record<string, unknown>> }

export interface SessionQueuedMessage {
  id: string;
  sessionId: string;
  text: string;
  model: string;
  effort: AgentEffort;
  maxTokens: number;
  temperature: number;
  accessMode: ToolAccessMode;
  createdAt: string;
  updatedAt: string;
}

export type ConversationStartupStatus = "running" | "completed" | "failed" | "cancelled";

export interface ConversationRunState {
  version: 1;
  runId: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  eventSequence: number;
  status: AgentRunStatus;
  startup: {
    loadId?: string;
    status: ConversationStartupStatus;
    phase: "engine" | "prompt" | "first-token";
    steps: EngineStartupStep[];
    progress?: EngineStartupProgress;
    detail?: string;
  };
}

export function initialConversationRunState(runId: string, startedAt: string): ConversationRunState {
  return {
    version: 1,
    runId,
    startedAt,
    updatedAt: startedAt,
    eventSequence: 0,
    status: "queued",
    startup: { status: "running", phase: "engine", steps: [] },
  };
}

/** The only reducer for chat-visible run lifecycle state. The host persists
 * its output and the desktop renders that same value after rehydration. */
export function advanceConversationRunState(state: ConversationRunState, event: Pick<AgentEventEnvelope, "runId" | "sequence" | "timestamp" | "type" | "data">): ConversationRunState {
  if (event.runId !== state.runId) return state;
  if (event.type === "run.queue.updated") {
    const status = event.data.status === "queued" ? "queued" : "running";
    return { ...state, status, updatedAt: event.timestamp, eventSequence: event.sequence };
  }
  if (event.type === "run.started") return { ...state, status: "running", updatedAt: event.timestamp, eventSequence: event.sequence };
  if (event.type === "model.startup.updated") {
    const phase = event.data.phase === "prompt" || event.data.phase === "first-token" ? event.data.phase : "engine";
    const loadId = stringValue(event.data.loadId);
    const newLoad = phase === "engine" && loadId && loadId !== state.startup.loadId
      && (state.status === "running" || state.status === "queued")
      && engineSteps(event.data.steps).some((step) => step.status === "running");
    if ((state.startup.status !== "running" && !newLoad) || event.sequence <= state.eventSequence) return state;
    if (phase === "engine" && state.startup.phase === "prompt" && (!loadId || loadId === state.startup.loadId)) return state;
    const progress = engineProgress(event.data.progress);
    return {
      ...state,
      updatedAt: event.timestamp,
      eventSequence: event.sequence,
      startup: {
        ...(loadId ? { loadId } : state.startup.loadId ? { loadId: state.startup.loadId } : {}),
        status: phase === "first-token" ? "completed" : "running",
        phase,
        steps: engineSteps(event.data.steps),
        ...(progress ? { progress } : {}),
        ...(phase === "first-token" ? { detail: "First token received" } : {}),
      },
    };
  }
  if (state.startup.status === "running" && isFirstResponseEvent(event)) {
    return {
      ...state,
      updatedAt: event.timestamp,
      eventSequence: event.sequence,
      startup: { ...state.startup, status: "completed", phase: "first-token", detail: "First token received" },
    };
  }
  const terminal = terminalStatus(event.type);
  if (!terminal) return state;
  const startupTerminal = state.startup.status === "completed"
    ? state.startup
    : {
        ...state.startup,
        status: terminal === "cancelled" ? "cancelled" as const : "failed" as const,
        detail: stringValue(event.data.error) ?? (terminal === "completed" ? "No token was returned" : "Response preparation failed"),
      };
  return {
    ...state,
    status: terminal,
    updatedAt: event.timestamp,
    completedAt: event.timestamp,
    eventSequence: event.sequence,
    startup: startupTerminal,
  };
}

export function conversationRunState(value: unknown): ConversationRunState | undefined {
  if (!record(value) || value.version !== 1 || typeof value.runId !== "string" || typeof value.startedAt !== "string"
    || typeof value.updatedAt !== "string" || !Number.isSafeInteger(value.eventSequence) || !runStatus(value.status)
    || !record(value.startup)) return undefined;
  const startup = value.startup;
  if (!startupStatus(startup.status) || !startupPhase(startup.phase) || !Array.isArray(startup.steps)) return undefined;
  const progress = engineProgress(startup.progress);
  return {
    version: 1,
    runId: value.runId,
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
    ...(typeof value.completedAt === "string" ? { completedAt: value.completedAt } : {}),
    eventSequence: Number(value.eventSequence),
    status: value.status,
    startup: {
      status: startup.status,
      ...(typeof startup.loadId === "string" ? { loadId: startup.loadId } : {}),
      phase: startup.phase,
      steps: engineSteps(startup.steps),
      ...(progress ? { progress } : {}),
      ...(typeof startup.detail === "string" ? { detail: startup.detail } : {}),
    },
  };
}

function terminalStatus(type: string): AgentRunStatus | undefined {
  if (type === "run.completed") return "completed";
  if (type === "run.failed") return "failed";
  if (type === "run.cancelled") return "cancelled";
  if (type === "run.interrupted") return "interrupted";
  return undefined;
}

function isFirstResponseEvent(event: Pick<AgentEventEnvelope, "type" | "data">): boolean {
  if (event.type === "assistant.delta" || event.type === "reasoning.delta") return typeof event.data.text === "string" && event.data.text.length > 0;
  return event.type === "tool.started" || event.type === "tool.approval.requested";
}

function engineSteps(value: unknown): EngineStartupStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((step): EngineStartupStep[] => record(step) && typeof step.id === "string" && typeof step.label === "string"
    && (step.status === "pending" || step.status === "running" || step.status === "completed" || step.status === "failed" || step.status === "skipped")
    ? [{ id: step.id, label: step.label, status: step.status, ...(typeof step.detail === "string" ? { detail: step.detail } : {}) }]
    : []);
}

function engineProgress(value: unknown): EngineStartupProgress | undefined {
  if (!record(value) || !Number.isFinite(Number(value.completed)) || !Number.isFinite(Number(value.total))) return undefined;
  return { completed: Number(value.completed), total: Number(value.total), ...(typeof value.phase === "string" ? { phase: value.phase } : {}) };
}

function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function stringValue(value: unknown): string | undefined { return typeof value === "string" && value ? value : undefined; }
function startupPhase(value: unknown): value is ConversationRunState["startup"]["phase"] { return value === "engine" || value === "prompt" || value === "first-token"; }
function startupStatus(value: unknown): value is ConversationStartupStatus { return value === "running" || value === "completed" || value === "failed" || value === "cancelled"; }
function runStatus(value: unknown): value is AgentRunStatus { return value === "queued" || value === "running" || value === "completed" || value === "failed" || value === "cancelled" || value === "interrupted"; }
