import { isActiveMediaJobStatus } from "@fitz/protocol";
import type { MediaJobSummary } from "./media-job-tracker.js";
import type { MessageAttachment } from "./conversation-message-feed.js";
import type { AppLocation } from "../navigation/navigation-history.js";
import { querySessionTranscript } from "./session-query-client.js";

type Json = Record<string, any>;

export interface ConversationSessionOptions {
  api: (path: string, method?: string, body?: unknown) => Promise<Json>;
  projects: {
    readonly currentSessionId: string | undefined;
    readonly currentProjectId: string | undefined;
    readonly projects: Array<{ id: string }>;
    activeProject(): { name: string } | undefined;
    currentSessionRecord(): { routeId?: string } | undefined;
    setCurrentProject(id: string | undefined): void;
    beginNewChat(): void;
    startSessionInProject(projectId: string, session: Json): void;
    startChat(session: Json): void;
  };
  sidebar: { ensureExpanded(projectId: string): void; beginCreateProject(): void };
  workspace: HTMLElement;
  messages: HTMLElement;
  composer: {
    resetContextStatus(): void;
    resetForNewChat(): void;
    setRoute(routeId: string): void;
    enterNewChat(projectName?: string): void;
    exitNewChat(): void;
    refreshBranches(): Promise<void>;
    focus(): void;
  };
  inspector: { reset(): void; setChat(id: string | undefined): void };
  context: { reset(): void; restore(tokens: number): void; refresh(): void };
  transcript: { restore(entries: Json[], page: Json): number; eventSequenceForRun(runId: string): number };
  runs: { active: () => boolean; detach(): void; attach(state: Json, afterSequence: number): void };
  recovery: { clear(): void; show(state: Json): void };
  assistantPerformance: { reset(): void };
  plan?: { reset(): void; update(plan: Json): void };
  mediaJobs: {
    reset(): void;
    watch(jobId: string): void;
    failureMessage(jobId: string, fallback: string): Promise<string>;
  };
  mediaFeed: { reset(): void; render(job: MediaJobSummary, failure?: string, artifact?: Json): void };
  restoreMediaPromptReferences?: (modality: MediaJobSummary["modality"], enqueuedAt: string, attachments: readonly MessageAttachment[]) => void;
  activity: { appendApproval(approval: Json): void; finishWork(completedAt?: string, placement?: "next-message"): void };
  artifacts: { load(): Promise<Json[]> };
  showConversation(): void;
  showStatus(message: string, tone: "error"): void;
  errorMessage(error: unknown): string;
  renderTree(): void;
  showNewChatLanding(): void;
  showLanding(hasTask?: boolean): void;
  prepareNewChat(): void;
  refreshControls(): void;
  resetWarmup(): void;
  /** Cancels any composer intent that belongs to the conversation being left. */
  resetIntent?: () => void;
  remember(location: AppLocation): void;
  loadingMessage(text: string): HTMLElement;
  appendSystem(message: string): void;
  messageQueue?: { reset(): void; load(sessionId: string): Promise<void>; dispatchNext(): void };
}

/** Owns new-chat state, session materialization, and durable conversation replay. */
export class ConversationSessionController {
  readonly #options: ConversationSessionOptions;
  #newChat = false;
  #inspectorChatId: string | undefined;
  #newChatGeneration = 0;
  #selectionGeneration = 0;
  #pendingSession: { generation: number; promise: Promise<string | undefined> } | undefined;

  constructor(options: ConversationSessionOptions) { this.#options = options; }

  get newChat(): boolean { return this.#newChat; }

  leaveNewChat(): void {
    if (this.#newChat) this.#newChatGeneration += 1;
    this.#options.resetIntent?.();
    this.#newChat = false;
    this.#options.workspace.classList.remove("new-chat-open");
    this.#options.composer.exitNewChat();
  }

  beginNewChat(projectBound: boolean): void {
    if (this.#options.runs.active()) {
      this.#options.showStatus("Stop the current response before starting a new chat", "error");
      return;
    }
    this.#options.showConversation();
    this.#selectionGeneration += 1;
    this.#newChatGeneration += 1;
    this.#options.resetIntent?.();
    this.#scopeInspector(undefined, true);
    const { projects, sidebar } = this.#options;
    if (projectBound) {
      if (projects.projects.length === 0) { sidebar.beginCreateProject(); return; }
      projects.setCurrentProject(projects.currentProjectId ?? projects.projects[0]!.id);
      if (!projects.currentProjectId) return;
      sidebar.ensureExpanded(projects.currentProjectId);
    } else projects.setCurrentProject(undefined);
    projects.beginNewChat();
    this.#newChat = true;
    this.#options.context.reset();
    this.#options.plan?.reset();
    this.#options.messageQueue?.reset();
    this.#options.composer.resetContextStatus();
    this.#options.composer.resetForNewChat();
    this.#options.workspace.classList.add("new-chat-open");
    this.#options.prepareNewChat();
    this.#options.composer.enterNewChat(projectBound ? projects.activeProject()?.name ?? "Project" : undefined);
    this.#options.resetWarmup();
    this.#options.renderTree();
    this.#options.showNewChatLanding();
    void this.#options.composer.refreshBranches();
    this.#options.context.refresh();
    this.#options.refreshControls();
    this.#options.remember({
      view: "conversation",
      path: ["new"],
      ...(projectBound && projects.currentProjectId ? { context: { projectId: projects.currentProjectId } } : {}),
    });
  }

  openNewChatForProject(id: string): void {
    this.#options.projects.setCurrentProject(id);
    this.#options.sidebar.ensureExpanded(id);
    this.beginNewChat(true);
  }

  async ensurePromptSession(title: string, routeId?: string): Promise<string | undefined> {
    const { projects } = this.#options;
    if (projects.currentSessionId) return projects.currentSessionId;
    if (!this.#newChat) return undefined;
    const generation = this.#newChatGeneration;
    if (this.#pendingSession?.generation === generation) return this.#pendingSession.promise;
    const projectId = projects.currentProjectId;
    const promise = this.#materializePromptSession(generation, projectId, title, routeId);
    this.#pendingSession = { generation, promise };
    try { return await promise; }
    finally {
      if (this.#pendingSession?.promise === promise) this.#pendingSession = undefined;
    }
  }

  async #materializePromptSession(generation: number, projectId: string | undefined, title: string, routeId?: string): Promise<string> {
    const payload = { title, ...(routeId ? { routeId } : {}) };
    const response = projectId
      ? await this.#options.api(`/api/v1/projects/${projectId}/sessions`, "POST", payload)
      : await this.#options.api("/api/v1/chats", "POST", payload);
    const { projects } = this.#options;
    if (generation !== this.#newChatGeneration || !this.#newChat || projects.currentSessionId || projects.currentProjectId !== projectId) {
      throw staleConversationError();
    }
    // Successful materialization exits the landing without invalidating the
    // generation that owns this response.
    this.#newChat = false;
    this.#options.workspace.classList.remove("new-chat-open");
    this.#options.composer.exitNewChat();
    if (projectId) projects.startSessionInProject(projectId, response.data);
    else projects.startChat(response.data);
    this.#scopeInspector(response.data.id, false);
    return response.data.id as string;
  }

  async selectSession(sessionId: string): Promise<void> {
    const generation = ++this.#selectionGeneration;
    const isCurrent = () => this.#selectionGeneration === generation && this.#options.projects.currentSessionId === sessionId;
    const { runs, assistantPerformance, recovery, mediaJobs, mediaFeed, composer, context, messages } = this.#options;
    this.#options.resetIntent?.();
    runs.detach();
    assistantPerformance.reset();
    recovery.clear();
    mediaJobs.reset();
    mediaFeed.reset();
    this.#options.plan?.reset();
    if (sessionId !== this.#inspectorChatId) this.#scopeInspector(sessionId, true);
    composer.resetContextStatus();
    const selectedSession = this.#options.projects.currentSessionRecord();
    if (selectedSession?.routeId) composer.setRoute(selectedSession.routeId);
    context.refresh();
    messages.replaceChildren(this.#options.loadingMessage("Loading conversation…"));
    try {
      const transcript = await querySessionTranscript(this.#options.api, sessionId);
      if (!isCurrent()) return;
      context.restore(this.#options.transcript.restore(transcript.data ?? [], transcript.page ?? {}));
    } catch (error) {
      if (!isCurrent()) return;
      messages.replaceChildren();
      this.#options.appendSystem(this.#options.errorMessage(error));
      this.#finishSelection(sessionId, isCurrent);
      return;
    }

    await this.#restorePendingApprovals(sessionId, isCurrent);
    try { await this.#options.messageQueue?.load(sessionId); }
    catch (error) { this.#reportAuxiliaryFailure("Could not load queued messages", error, isCurrent); }
    if (!isCurrent()) return;
    await this.#restoreRunState(sessionId, isCurrent);
    if (!isCurrent()) return;
    this.#options.messageQueue?.dispatchNext();
    context.refresh();
    if (!messages.childElementCount) this.#options.showLanding(true);
    messages.scrollTop = messages.scrollHeight;
    const sessionArtifacts = await this.#restoreArtifacts(isCurrent);
    if (!isCurrent()) return;
    try { await this.#loadMediaJobs(sessionId, sessionArtifacts, isCurrent); }
    catch (error) { this.#reportAuxiliaryFailure("Could not load media jobs", error, isCurrent); }
    this.#finishSelection(sessionId, isCurrent);
  }

  async #restorePendingApprovals(sessionId: string, isCurrent: () => boolean): Promise<void> {
    try {
      const response = await this.#options.api(`/api/v1/sessions/${sessionId}/tool-approvals?status=pending`);
      if (!isCurrent()) return;
      for (const approval of response.data ?? []) this.#options.activity.appendApproval(approval);
    } catch (error) {
      this.#reportAuxiliaryFailure("Could not load pending approvals", error, isCurrent);
    }
  }

  async #restoreRunState(sessionId: string, isCurrent: () => boolean): Promise<void> {
    let runState: Json;
    try { runState = await this.#options.api(`/api/v1/sessions/${sessionId}/agent-run-state`); }
    catch (error) {
      this.#reportAuxiliaryFailure("Could not load run state", error, isCurrent);
      return;
    }
    if (!isCurrent()) return;
    if (runState.data?.status === "queued" || runState.data?.status === "running") {
      try {
        const plan = await this.#options.api(`/api/v1/agent/runs/${runState.data.id}/plan`);
        if (!isCurrent()) return;
        if (plan.data?.status !== "completed") this.#options.plan?.update(plan.data);
      } catch {
        // A newly queued run may not have created its first durable plan yet.
      }
      if (!isCurrent()) return;
      this.#options.runs.attach(runState.data, this.#options.transcript.eventSequenceForRun(String(runState.data.id)));
    } else {
      this.#options.plan?.reset();
      if (runState.data?.resumable) this.#options.recovery.show(runState.data);
    }
  }

  async #restoreArtifacts(isCurrent: () => boolean): Promise<Json[]> {
    try {
      const artifacts = await this.#options.artifacts.load();
      return isCurrent() ? artifacts : [];
    } catch (error) {
      this.#reportAuxiliaryFailure("Could not load artifacts", error, isCurrent);
      return [];
    }
  }

  #reportAuxiliaryFailure(label: string, error: unknown, isCurrent: () => boolean): void {
    if (isCurrent()) this.#options.showStatus(`${label}: ${this.#options.errorMessage(error)}`, "error");
  }

  #finishSelection(sessionId: string, isCurrent: () => boolean): void {
    if (!isCurrent()) return;
    this.#options.refreshControls();
    this.#options.composer.focus();
    this.#options.remember({
      view: "conversation",
      path: ["session", sessionId],
      ...(this.#options.projects.currentProjectId ? { context: { projectId: this.#options.projects.currentProjectId } } : {}),
    });
  }

  async showNoSession(): Promise<void> {
    this.#selectionGeneration += 1;
    this.#options.plan?.reset();
    this.#options.mediaJobs.reset();
    this.#options.mediaFeed.reset();
    this.#scopeInspector(undefined, true);
    this.#options.context.reset();
    this.#options.context.refresh();
    if (this.#options.projects.currentProjectId) this.openNewChatForProject(this.#options.projects.currentProjectId);
    else this.#options.showLanding();
    await this.#options.artifacts.load();
  }

  #scopeInspector(id: string | undefined, reset: boolean): void {
    if (reset) this.#options.inspector.reset();
    this.#options.inspector.setChat(id);
    this.#inspectorChatId = id;
  }

  async #loadMediaJobs(sessionId: string, sessionArtifacts: Json[], isCurrent: () => boolean): Promise<void> {
    const response = await this.#options.api(`/api/v1/media/jobs?sessionId=${encodeURIComponent(sessionId)}&limit=100&includeLineage=true`);
    if (!isCurrent()) return;
    const jobs = Array.isArray(response.data) ? [...response.data].reverse() as MediaJobSummary[] : [];
    let hasActiveJob = false;
    for (const job of jobs) {
      if (!isCurrent()) return;
      const references = legacyMediaJobReferences(job, sessionArtifacts);
      if (references) this.#options.restoreMediaPromptReferences?.(job.modality, job.enqueuedAt, references);
      const artifact = job.artifactId ? sessionArtifacts.find((item) => item.id === job.artifactId) : undefined;
      if (isActiveMediaJobStatus(job.status)) {
        hasActiveJob = true;
        this.#options.mediaFeed.render(job, undefined, artifact);
        this.#options.mediaJobs.watch(job.id);
        continue;
      }
      const failure = job.status === "completed" ? undefined : await this.#options.mediaJobs.failureMessage(job.id, job.errorCode ?? `Media generation ${job.status}`);
      if (!isCurrent()) return;
      this.#options.mediaFeed.render(job, failure, artifact);
    }
    if (!isCurrent()) return;
    // Restoring media lineage must not close an activity group that belongs to
    // an agent run we just reattached. Live run events should keep extending
    // that same group until AgentRunController observes the terminal event.
    if (!hasActiveJob && !this.#options.runs.active()) {
      this.#options.activity.finishWork(undefined, "next-message");
    }
    this.#options.messages.scrollTop = this.#options.messages.scrollHeight;
  }
}

function staleConversationError(): Error {
  return Object.assign(new Error("Conversation changed while the chat was being created"), { name: "AbortError" });
}

function legacyMediaJobReferences(job: MediaJobSummary, sessionArtifacts: Json[]): MessageAttachment[] | undefined {
  if (job.sourceJobId || typeof job.enqueuedAt !== "string" || !Array.isArray(job.params?.refs) || !job.params.refs.length) return undefined;
  const byId = new Map(sessionArtifacts.map((artifact) => [artifact.id, artifact]));
  const attachments: MessageAttachment[] = [];
  for (const reference of job.params.refs) {
    if (typeof reference?.artifactId !== "string") return undefined;
    const artifact = byId.get(reference.artifactId);
    if (!artifact || typeof artifact.id !== "string" || typeof artifact.name !== "string"
      || typeof artifact.mimeType !== "string" || typeof artifact.kind !== "string") return undefined;
    attachments.push({
      id: artifact.id,
      name: artifact.name,
      mimeType: artifact.mimeType,
      kind: artifact.kind,
      ...(typeof artifact.byteSize === "number" ? { byteSize: artifact.byteSize } : {}),
    });
  }
  return attachments;
}
