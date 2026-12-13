import { appendMarkdown, configureChatContentRuntime, refreshDiagramThemes, setMarkdown } from "./markdown.js";
import { bindThemeSurfaces } from "./ui/theme/runtime.js";
import { bindDesignSelector } from "./ui/theme/design-selector.js";
import { refreshPreviewThemes } from "./ui/inspector/resource-inspector.js";
import { estimateTokens } from "./context-estimate.js";
import { MessageActions, type EditMessageSubmission } from "./ui/chat/message-actions.js";
import { AssistantPerformance } from "./ui/chat/assistant-performance.js";
import { ActivityTimeline } from "./ui/chat/activity-timeline.js";
import { AgentRunController } from "./ui/chat/agent-run-controller.js";
import { AgentPlanPanel } from "./ui/chat/agent-plan-panel.js";
import { RunRecoveryView } from "./ui/chat/run-recovery-view.js";
import { MediaJobFeed } from "./ui/chat/media-job-feed.js";
import { MediaActionClient } from "./ui/chat/media-action-client.js";
import { MediaJobTracker, type MediaJobSummary } from "./ui/chat/media-job-tracker.js";
import { Composer, type ComposerSubmission, type PastedAttachment } from "./ui/chat/composer.js";
import { ConversationLanding } from "./ui/chat/conversation-landing.js";
import { ConversationMessageFeed, type MessageAttachment } from "./ui/chat/conversation-message-feed.js";
import { ConversationTranscript } from "./ui/chat/conversation-transcript.js";
import { findDurableUserArticle } from "./ui/chat/conversation-turn-dom.js";
import { ConversationContextController } from "./ui/chat/conversation-context.js";
import { ConversationSessionController } from "./ui/chat/conversation-session.js";
import { querySessionTranscript } from "./ui/chat/session-query-client.js";
import { PromptSubmissionController } from "./ui/chat/prompt-submission.js";
import { ExecutionIntentClient } from "./ui/chat/execution-intent-client.js";
import { SessionMessageQueue } from "./ui/chat/session-message-queue.js";
import { serializeComposerReferences } from "./ui/chat/composer-references.js";
import { MediaCreationForm } from "./ui/chat/media-creation-form.js";
import { ConnectionWorkspaceController, type FixedRouteId } from "./ui/connections/connection-workspace.js";
import { textRouteOptions, textRouteRecipe } from "./ui/routes/text-route-presentation.js";
import { InspectorPanel } from "./ui/inspector/inspector-panel.js";
import { InAppBrowser } from "./ui/browser/in-app-browser.js";
import { AdaptiveWorkspace } from "./ui/layout/adaptive-workspace.js";
import { ConversationLayout } from "./ui/layout/conversation-layout.js";
import { ManagementPageLayout, managementRefreshIcon } from "./ui/layout/management-page.js";
import { WorkspacePageController } from "./ui/layout/workspace-pages.js";
import { AppNavigationController } from "./ui/navigation/app-navigation.js";
import { CustomSelectController } from "./ui/primitives/custom-select.js";
import { ActionStatusView, type ActionStatusTone } from "./ui/primitives/action-status.js";
import { requiredElement as element, requiredQuery as query, svgIcon as svg, textBlock } from "./ui/primitives/dom.js";
import { suppressNativeTooltips } from "./ui/primitives/native-tooltip-policy.js";
import { ResizablePane } from "./ui/primitives/resizable-pane.js";
import { OverlayHost } from "./ui/primitives/overlay-host.js";
import { PluginsPageController } from "./ui/plugins/plugins-page.js";
import { ModelsPageController } from "./ui/models/models-page.js";
import { AdministrationPageController } from "./ui/administration/administration-page.js";
import { createHostingPageClient, HostingPageController } from "./ui/administration/hosting-page-controller.js";
import { createUsagePageClient, UsagePageController } from "./ui/usage/usage-page.js";
import { PlaybookWorkspaceController } from "./ui/playbooks/playbook-workspace.js";
import { ProjectsController } from "./ui/projects/projects.js";
import { ProjectSidebarController } from "./ui/sidebar/project-sidebar.js";
import { SidebarActivityController } from "./ui/sidebar/sidebar-activity.js";
import { LocalHostBootstrapController, type LocalHostBootstrapSnapshot } from "./ui/startup/local-host-bootstrap.js";
import { isTransientHostConnectionFailure } from "./ui/startup/host-connection-error.js";
import { isActiveRunConflict, isTerminalRunSubmissionError } from "./ui/chat/run-submission-error.js";
import { WorkQueueController } from "./ui/queue/work-queue.js";
import { ArtifactController } from "./ui/artifacts/artifact-controller.js";
import { assertHostContract } from "./client-error.js";
import { HostApiClient } from "./host-api-client.js";
import { parseManagementConfiguration, parseManagementRoute, parsePublicConfiguration, type ChatDefaults, type ManagementConfiguration } from "./management-configuration.js";
import type { ChatContentDocument, EditedUserTurn, EditUserTurnRequest, RegenerateAssistantTurnRequest, RegeneratedAssistantTurn, MediaPromptProposal } from "@fitz/protocol";
import { DEFAULT_EXECUTION_RESIDENCY_POLICY } from "@fitz/protocol";

type Json = Record<string, any>;
type ApiData<T> = { data: T };

suppressNativeTooltips();
const unbindDesignSelector = bindDesignSelector(element("design-selector") as HTMLSelectElement, element("design-status"));
const unbindThemeSurfaces = bindThemeSurfaces(colors => window.fitz.setNativeThemeColors?.(colors), () => {
  refreshPreviewThemes();
  refreshDiagramThemes();
});
window.addEventListener("pagehide", unbindThemeSurfaces, { once: true });
window.addEventListener("pagehide", unbindDesignSelector, { once: true });

let queueRefreshTimer: ReturnType<typeof setTimeout> | undefined;
let sidebarActivity: SidebarActivityController | undefined;
let currentUserId: string | undefined;
let currentIsAdministrator = false;
let managementConfiguration: ManagementConfiguration | undefined;
let initialNavigationPending = true;
let workspaceBootstrap: LocalHostBootstrapController;

const shell = query(".app-shell");
const workspaceHeader = query(".workspace-header");
const messages = element("messages");
const workspace = query(".workspace");
const projectTitle = element("project-title");
const taskTitle = element("task-title");
const engineState = element("engine-state");
const routeState = element("route-state");
const inspectorRenderToggle = element("inspector-render-toggle") as HTMLButtonElement;
const inspectorArtifacts = element("inspector-artifacts") as HTMLButtonElement;
const updateButton = element("update") as HTMLButtonElement;
const selectPopover = element("select-popover");
const sidebarResizer = element("sidebar-resizer");
const playbookPage = element("playbook-page");
const connectionsButton = element("manage-connections") as HTMLButtonElement;
const pluginsPage = element("plugins-page");
const pluginsButton = element("manage-plugins") as HTMLButtonElement;
const modelsPage = element("models-page");
const modelsButton = element("manage-models") as HTMLButtonElement;
const overlayHost = new OverlayHost(document);
const actionStatus = new ActionStatusView(document, { mount: workspace });
const administrationPage = element("administration-page");
const administrationButton = element("manage-administration") as HTMLButtonElement;
const hostApi = new HostApiClient(window.fitz);
const api = (path: string, method = "GET", body?: unknown): Promise<Json> => hostApi.request<Json>(path, method, body);

// Every management tab is built from the same layout component: a header with
// tabs and actions plus one or more content columns, so switching between
// Connections, Playbooks, Plugins, and Administration never shifts the chrome.
const playbookLayout = new ManagementPageLayout(playbookPage, {
  actions: [{ id: "refresh-playbooks", icon: managementRefreshIcon, label: "Refresh engines" }],
});
playbookLayout.addContent({
  id: "management-browser",
  title: "Playbooks",
  titleId: "management-title",
  description: "Configure adapters for engines installed in the inference registry.",
  descriptionId: "management-description",
  search: { id: "playbook-search", placeholder: "Search playbooks" },
  body: [element("playbook-list")],
  before: element("management-editor"),
});
const pluginsLayout = new ManagementPageLayout(pluginsPage, {
  tabs: [
    { id: "extension-tab", label: "Extensions", dataset: { type: "extension" }, active: true },
    { id: "skill-tab", label: "Skills", dataset: { type: "skill" } },
    { id: "prompt-tab", label: "Prompts", dataset: { type: "prompt" } },
    { id: "custom-tab", label: "Built-in", dataset: { type: "custom" } },
  ],
  actions: [{ id: "refresh-plugins", icon: managementRefreshIcon, label: "Refresh packages" }],
});
pluginsLayout.addContent({
  id: "plugins-view",
  title: "Extensions",
  titleId: "plugins-title",
  description: "Extend Pi with packages from the community catalog.",
  search: { id: "plugin-search", placeholder: "Search plugins" },
  body: [element("plugins-installed-section"), element("plugins-skills-section"), element("plugins-discover-section"), element("plugins-custom-section")],
});
const modelsLayout = new ManagementPageLayout(modelsPage, {
  tabs: [
    { id: "llm-tab", label: "LLMs", dataset: { category: "llm" }, active: true },
    { id: "vision-tab", label: "Vision", dataset: { category: "vision" } },
  ],
  actions: [{ id: "refresh-models", icon: managementRefreshIcon, label: "Refresh models" }],
});
modelsLayout.addContent({
  id: "models-view",
  title: "LLMs",
  titleId: "models-title",
  description: "Browse text models and image or video generation models on Hugging Face.",
  search: { id: "model-search", placeholder: "Search models" },
  body: [element("models-downloaded-section"), element("models-discover-section")],
});
const administrationLayout = new ManagementPageLayout(administrationPage, {
  tabs: [
    { id: "hosting-users-tab", label: "Users", active: true },
    { id: "hosting-usage-tab", label: "Usage" },
    { id: "hosting-advanced-tab", label: "Advanced" },
  ],
  actions: [{ id: "refresh-administration", icon: managementRefreshIcon, label: "Refresh administration" }],
});
administrationLayout.addContent({
  title: "Hosting",
  description: "Host your models, manage people, and understand how the service is used.",
  body: [element("administration-sections")],
});
let conversationLayout: ConversationLayout | undefined;
let adaptiveWorkspace: AdaptiveWorkspace | undefined;
let inAppBrowser!: InAppBrowser;
let closeBrowserPreview = (): void => {};
let syncBrowserPreview = (): void => {};
const executionIntents = new ExecutionIntentClient({
  api,
  sessionId: () => projects.currentSessionId,
});
let sessionMessageQueue: SessionMessageQueue | undefined;
const sidebarPane = new ResizablePane({
  divider: sidebarResizer, storageKey: "fitz-sidebar-width", defaultValue: 254, minimum: 240, maximum: 520,
  pointerValue: (event) => event.clientX,
  apply: (value) => shell.style.setProperty("--sidebar-width", `${value}px`),
});
const inspectorPanel = new InspectorPanel({
  mount: workspace,
  tabMount: workspaceHeader,
  getProjectRoot: () => String(projects?.activeWorkspaceRoot() ?? ""),
  getSearchRoots: () => chatFileSearchRoots(),
  showStatus,
  renderToggle: inspectorRenderToggle,
  onLayoutChange: () => { adaptiveWorkspace?.sync(); conversationLayout?.sync(); syncBrowserPreview(); },
  onOpenChange: (open) => { if (!open) closeBrowserPreview(); },
  onContentViewChange: () => closeBrowserPreview(),
  onBrowserViewChange: () => inAppBrowser.show(),
});
inAppBrowser = new InAppBrowser({ mount: inspectorPanel.browserMount, bridge: window.fitz, showStatus });
closeBrowserPreview = () => inAppBrowser.close();
syncBrowserPreview = () => inAppBrowser.syncBounds();
const composer: Composer = new Composer({
  mount: workspace,
  overlayHost,
  getProjectRoot: () => String(projects?.activeProject()?.rootPath ?? "") || undefined,
  bridge: window.fitz,
  closeAllPopovers: closePopovers,
  onRouteChange: () => handleRouteChange(),
  onEffortChange: () => { refreshAgentTopology(); conversationContext.refresh(); },
  onCompact: () => conversationContext.compact(),
  onSubmit: (submission) => {
    // Agent messages written during a run wait in the durable session inbox.
    // Explicit "Send now" on an inbox row remains the steering action.
    if (agentRuns.active && !submission.mediaCommand) {
      const queuedText = [serializeComposerReferences(submission.references ?? []), submission.content].filter(Boolean).join("\n").trim();
      if (queuedText) void sessionMessageQueue?.enqueue(queuedText).then(() => composer.clearDraft()).catch((error) => showStatus(errorMessage(error), "error"));
      else void agentRuns.cancel();
    } else if (mediaJobs.active && !submission.mediaCommand && submission.content.trim().length === 0) {
      void mediaJobs.cancelActive().catch((error) => showStatus(errorMessage(error), "error"));
    } else return sendPrompt(submission);
  },
  onIntentChange: (intent) => {
    executionIntents.setForeground(intent ? {
      type: DEFAULT_EXECUTION_RESIDENCY_POLICY.mediaCommand.intentType,
      payload: { modality: intent.modality, routeId: intent.modality },
      priority: DEFAULT_EXECUTION_RESIDENCY_POLICY.mediaCommand.priority,
      ttlMs: DEFAULT_EXECUTION_RESIDENCY_POLICY.intents.mediaTtlMs,
    } : undefined);
  },
  onInput: (text) => {
    conversationContext.refresh();
    refreshComposerState();
    if (composer.submission.mediaCommand) {
      executionIntents.cancelPendingPreparation();
      agentRuns.resetWarmup();
    } else {
      executionIntents.scheduleChat(text, composer.controls.routeId);
    }
  },
  onValueChange: () => { conversationContext.refresh(); refreshComposerState(); },
  onAttach: () => artifactController.choose(),
  onDismissProject: showNewChatLanding,
  onPreviewPasted: (kind, url, mimeType, name) => {
    if (kind === "pdf") inspectorPanel.previewPdf(url, mimeType, name);
    else inspectorPanel.previewMedia(kind, url, mimeType, name);
  },
  onWorktreeCreated: async (path) => {
    const project = projects.activeProject();
    if (!project) return;
    await api(`/api/v1/projects/${project.id}`, "PATCH", { rootPath: path });
    project.rootPath = path;
  },
  onError: (message) => showStatus(message, "error"),
  isRunning: () => agentRuns.active,
  referenceProviders: [
    {
      id: "workspace",
      search: async (query) => {
        const root = projects.activeWorkspaceRoot();
        if (!root) return [];
        return (await window.fitz.listWorkspaceReferences(root, query)).map((reference) => ({ ...reference, providerId: "workspace", detail: reference.value }));
      },
    },
    {
      id: "sessions",
      search: async (query) => {
        const needle = query.toLowerCase();
        const sessions = [...projects.chats, ...[...projects.sessionsByProject.values()].flat()];
        return sessions.filter((session) => session.id !== projects.currentSessionId && (!needle || session.title.toLowerCase().includes(needle)))
          .slice(0, 12).map((session) => ({ providerId: "sessions", kind: "session" as const, label: session.title, value: session.id, detail: "Past chat" }));
      },
    },
  ],
});
const agentPlanPanel = new AgentPlanPanel(composer.root);
const conversationContext: ConversationContextController = new ConversationContextController({
  draft: () => composer.value,
  estimateTokens,
  configuredLimit: () => {
    const topology = managementConfiguration?.agentTopologies?.[composer.controls.routeId];
    const resolved = Number(topology?.orchestratorContextTokens);
    if (Number.isFinite(resolved) && resolved > 0) return resolved;
    const recipe = textRouteRecipe(managementConfiguration, composer.controls.routeId as FixedRouteId);
    const value = Number(recipe?.contextTokens);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  },
  updateMeter: (tokens, limit) => composer.controls.updateContext(tokens, limit),
  currentSessionId: () => projects.currentSessionId,
  routeId: () => composer.controls.routeId,
  compact: async (sessionId, routeId) => (await api(`/api/v1/sessions/${sessionId}/compact`, "POST", { model: routeId })).data,
  refreshSessionEstimate: async (sessionId) => {
    const response = await querySessionTranscript(api, sessionId, { limit: 1 });
    const estimate = Number(response.page.estimatedContextTokens);
    return Number.isFinite(estimate) && estimate >= 0 ? estimate : undefined;
  },
  setStatus: (message, loading) => composer.controls.setContextStatus(message, loading),
  appendContext: (message) => activityTimeline.appendContext(message),
  refreshControls: refreshComposerState,
  errorMessage,
});
conversationLayout = new ConversationLayout({ workspace, messages, composer: composer.root, scrollButton: composer.scrollButton, inspectorWidth: () => inspectorPanel.width() });
adaptiveWorkspace = new AdaptiveWorkspace({ shell, workspace, onLayoutChange: () => conversationLayout?.sync() });
new CustomSelectController(overlayHost, selectPopover, closePopovers);
const projectSidebar: ProjectSidebarController = new ProjectSidebarController({
  mount: element("projects"),
  pinnedMount: element("pinned"),
  pinnedSection: element("pinned-section"),
  chatsMount: element("chats"),
  archivedToggle: element("archived-toggle") as HTMLButtonElement,
  archivedCount: element("archived-count"),
  archivedMount: element("archived-chats"),
  overlayHost,
  closePopovers,
  selectProject: (projectId) => void projects.selectProject(projectId),
  selectSession: (sessionId, projectId) => void projects.selectSession(sessionId, true, projectId),
  newChat: openNewChatForProject,
  openProjectPath: (path) => void projects.openProjectPath(path),
  createWorktree: openProjectWorktreeSetup,
  archiveProjectChats: (projectId) => void projects.archiveProjectChats(projectId),
  removeProject: (projectId) => void projects.removeProject(projectId),
  renameSession: (sessionId, projectId, title) => void projects.renameSession(sessionId, projectId, title),
  renameProject: (projectId, name) => void projects.renameProject(projectId, name),
  createProject: (name, rootPath) => { void projects.createProject(name, rootPath).then((created) => { if (created && projects.currentProjectId) openNewChatForProject(projects.currentProjectId); }); },
  chooseFolder: () => window.fitz.chooseFolder(),
  onError: (error) => showStatus(errorMessage(error), "error"),
  archiveSession: (sessionId, projectId) => { projects.setCurrentProject(projectId); projects.setCurrentSession(sessionId); void projects.archiveCurrentTask(); },
  restoreSession: (sessionId, projectId) => projects.restoreSession(sessionId, projectId),
  removeSession: (sessionId, projectId) => projects.removeSession(sessionId, projectId),
  copyValue: (value, message) => void copyValue(value, message),
  continueSession: (session, projectId) => void projects.continueInNewChat(session, projectId),
});
const projects: ProjectsController = new ProjectsController({
  api,
  bridge: { openPath: (path) => window.fitz.openPath(path) },
  sidebar: {
    ensureExpanded: (projectId) => projectSidebar.ensureExpanded(projectId),
    hasExpandedProjects: () => projectSidebar.hasExpandedProjects(),
    removeProjectState: (projectId) => projectSidebar.removeProjectState(projectId),
  },
  showStatus,
  errorMessage,
  closePopovers,
  showConversationWorkspace: () => appNavigation.showConversation(),
  leaveNewChat: () => conversationSessions.leaveNewChat(),
  renderTree,
  refreshComposerState,
  rememberLocation: (location) => appNavigation.remember(location),
  onSessionSelected: (sessionId) => conversationSessions.selectSession(sessionId),
  onNoSession: () => conversationSessions.showNoSession(),
});
const activityTimeline = new ActivityTimeline({
  messages,
  projectRoot: () => projects.activeWorkspaceRoot() ?? "",
  inspectResource: (reference) => inspectorPanel.inspect(reference),
  decideApproval: async (approvalId, decision, request) => {
    const response = await api(`/api/v1/tool-approvals/${approvalId}/decision`, "POST", { decision, ...(request ? { request } : {}) });
    return response.data?.status === "approved" ? "approved" : "denied";
  },
  showStatus,
});
const conversationTranscript = new ConversationTranscript({
  messages,
  activity: activityTimeline,
  appendMessage,
  appendCommentary,
  rebuildHistory: (history) => composer.rebuildHistory(history),
  resetPlan: () => agentPlanPanel.reset(),
  appendChangeSummary: (files) => appendChangeSummary(files),
  renderMedia: (job, artifact, references, failure) => {
    if (!job.sourceJobId && job.enqueuedAt && references?.length) conversationMessages.restoreLegacyMediaReferences(job.modality, job.enqueuedAt, references as MessageAttachment[]);
    mediaJobFeed.render(job as MediaJobSummary, failure ?? job.errorCode, artifact, "timeline");
    if (["queued", "started", "progressing"].includes(job.status)) mediaJobs.watch(job.id);
  },
  loadEarlier: async (beforeSequence) => {
    const sessionId = projects.currentSessionId;
    if (!sessionId) return { data: [], page: { hasEarlier: false } };
    return querySessionTranscript(api, sessionId, { before: beforeSequence, limit: 250 });
  },
});
const conversationLanding = new ConversationLanding({
  messages,
  clearActivity: () => activityTimeline.clear(),
  createProject: () => projectSidebar.beginCreateProject(),
  retryConnection: () => workspaceBootstrap.retry(),
  updateTitles,
});
workspaceBootstrap = new LocalHostBootstrapController({
  connect: loadLocalWorkspace,
  restartHost: () => window.fitz.retryLocalHost(),
  onStateChange: reflectLocalHostState,
  errorMessage,
});
const agentQueue = new WorkQueueController({
  list: element("request-queue"),
  count: element("queue-count"),
  api,
  showStatus,
  errorMessage,
});
sidebarActivity = new SidebarActivityController({
  api,
  onChange: () => renderTree(),
});
const artifactController: ArtifactController = new ArtifactController({
  list: element("artifacts"),
  fileInput: element("artifact-file") as HTMLInputElement,
  pickButton: element("add-artifact") as HTMLButtonElement,
  getSessionId: () => projects.currentSessionId,
  isNewChat: () => conversationSessions.newChat,
  api,
  uploadFile: (sessionId, file) => hostApi.uploadArtifact<Json>(sessionId, file),
  setSessionArtifacts: (items) => inspectorPanel.setSessionArtifacts(items),
  previewArtifact: (artifact, source, list) => inspectorPanel.previewArtifact(artifact, source, list),
  openInspector: () => inspectorPanel.open(),
  clearChips: () => composer.clearArtifactChips(),
  addChip: (name, detail, preview, remove) => composer.addArtifactChip(name, detail, preview, remove),
  stageFile: (file) => composer.attachFile(file),
  showStatus,
  errorMessage,
});
configureChatContentRuntime({
  openReference: (reference) => window.dispatchEvent(new CustomEvent("fitz:open-resource", { detail: { reference } })),
  openArtifact: (artifactId) => { void openChatArtifact(artifactId); },
  resolveMedia: (reference, kind) => resolveChatMedia(reference, kind),
  canEditDiagram: () => !agentRuns.active && !promptSubmission.admitting,
  onDiagramEditBlocked: () => showStatus("Wait for the current response before editing a diagram.", "error"),
  onDiagramEditError: error => showStatus(errorMessage(error), "error"),
  saveDiagram: async ({ target, blockId, from, to }) => {
    const article = target.closest<HTMLElement>("article.message");
    const sessionId = projects.currentSessionId;
    if (!sessionId || !article) throw new Error("Open the saved chat before editing this diagram.");
    const runId = article.dataset.streamRun ?? article.dataset.runId ?? target.dataset.streamRun;
    const messageId = article.dataset.transcriptId;
    const response = await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/diagrams`, "PATCH", { messageId, runId, blockId, from, to });
    article.dataset.transcriptId = response.data.id;
    return { text: String(response.data.content.text), document: response.data.content.document };
  },
});
const mediaActions = new MediaActionClient(api);
const mediaJobFeed = new MediaJobFeed({
  messages,
  finishWork: (completedAt) => activityTimeline.finishWork(completedAt),
  appendAssistant: (text, createdAt) => conversationMessages.appendDetached("assistant", text, createdAt),
  openArtifact: (artifact) => inspectorPanel.previewArtifact(artifact),
  downloadArtifact: async (artifact) => window.fitz.saveArtifact({ artifactId: String(artifact.id ?? ""), name: String(artifact.name ?? "media") }),
  retry: (job) => mediaActions.submit(`/api/v1/media/jobs/${encodeURIComponent(job.id)}/retry`),
  editImage: async (job, prompt, promptProvenance) => {
    return mediaActions.submit(`/api/v1/media/jobs/${encodeURIComponent(job.id)}/edits`, { prompt, ...(promptProvenance ? { promptProvenance } : {}) });
  },
  animateImage: async (job, prompt, promptProvenance) => {
    return mediaActions.submit(`/api/v1/media/jobs/${encodeURIComponent(job.id)}/animations`, { prompt, ...(promptProvenance ? { promptProvenance } : {}) });
  },
  requestProposal: async ({ modality, operation, prompt, refs }, signal) => {
    if (signal?.aborted) return undefined;
    try {
      const response = await api("/api/v1/media/prompt-proposals", "POST", { modality, operation, prompt, refs });
      return signal?.aborted ? undefined : (response.data as MediaPromptProposal | undefined);
    } catch { return undefined; }
  },
  watch: (jobId) => mediaJobs.watch(jobId),
  showStatus,
  errorMessage,
});
const mediaJobs = new MediaJobTracker({
  api,
  onActiveChange: refreshComposerState,
  onProgress: (job) => mediaJobFeed.render(job),
  onConnectionChange: (jobId, message) => mediaJobFeed.connectionChanged(jobId, message),
  onTerminal: async (job, failure) => {
    if (job.sessionId && job.sessionId !== projects.currentSessionId) return;
    const sessionId = projects.currentSessionId;
    const artifactsForSession = job.status === "completed" ? await artifactController.load() : [];
    if (sessionId !== projects.currentSessionId) return;
    const artifact = job.artifactId ? artifactsForSession.find((item) => item.id === job.artifactId) : undefined;
    if (job.status === "completed" && !artifact) throw new Error("The generated artifact is not available yet");
    mediaJobFeed.render(job, failure, artifact);
    if (artifact) {
      try { await inspectorPanel.previewArtifact(artifact); }
      catch (error) { showStatus(`Media saved, but the preview could not open: ${errorMessage(error)}`, "error"); }
    }
  },
});
// Pre-submission media creation UI embedded in the chat: /image, /video, and
// /audio commands render this card so the user reviews prompt + parameters
// before the job is created.
const mediaCreationForm = new MediaCreationForm({ messages });
const agentRuns = new AgentRunController({
  followSessionRun: (sessionId) => { void conversationSessions.reattachActiveRun(sessionId); },
  isActiveRunConflict,
  messages,
  activity: activityTimeline,
  api,
  subscribeAgentEvents: (input, listener) => window.fitz.subscribeAgentEvents(input, listener),
  appendAssistant: (runId, createdAt, requestId) => appendMessage("assistant", "", createdAt, runId, [], requestId ? { requestId } : undefined),
  appendAssistantDelta: (target, delta) => appendMarkdown(target, delta),
  replaceAssistant: (target, text) => setMarkdown(target, text),
  loadFinalAssistant: async (runId) => {
    const sessionId = projects.currentSessionId;
    if (!sessionId) return undefined;
    const response = await querySessionTranscript(api, sessionId);
    const entry = [...response.data].reverse().find((candidate: Json) =>
      candidate.kind === "message" && candidate.role === "assistant"
      && candidate.content?.runId === runId && candidate.content?.phase === "final");
    const text = typeof entry?.content?.text === "string" ? entry.content.text : "";
    return text ? { text, ...(typeof entry?.createdAt === "string" ? { createdAt: entry.createdAt } : {}), ...(typeof entry?.content?.requestId === "string" ? { requestId: entry.content.requestId } : {}) } : undefined;
  },
  runStateForRun: (runId) => conversationTranscript.runStateForRun(runId),
  appendSystem: appendSystemOrReconnect,
  appendChangeSummary: (files) => appendChangeSummary(files),
  registerGeneratedFile: (path, action) => inspectorPanel.registerGeneratedFile(path, action),
  addTokenEstimate: (text) => { conversationContext.add(text); conversationContext.refresh(); },
  recalibrateEstimate: (tokens) => conversationContext.recalibrate(tokens),
  setStatus,
  setEngineState: (state) => { engineState.textContent = state; },
  refreshControls: refreshAgentRunState,
  queueVisible: () => inspectorPanel.isOpen,
  refreshQueue: () => agentQueue.refresh(),
  showStatus,
  errorMessage,
  terminalReplayError: isTerminalRunSubmissionError,
  updatePlan: (result) => { agentPlanPanel.updateFromToolResult(result); },
  clearPlan: () => agentPlanPanel.reset(),
  onRunSettled: async () => { await loadManagementConfiguration(false); },
  onIdle: () => sessionMessageQueue?.dispatchNext(),
  refreshAssistantPerformance: (runId) => assistantPerformance.refresh(runId),
  applyAssistantPerformance: (runId, usage) => assistantPerformance.recordFromEvent(runId, usage),
  isSessionCurrent: (sessionId) => projects.currentSessionId === sessionId,
  showRecovery: (run) => { runRecovery.show(run); },
  onMediaJobSubmitted: (jobId, toolName) => {
    const modality = toolName === "generate_image" ? "image" : toolName === "generate_audio" ? "audio" : "video";
    mediaJobFeed.render({ id: jobId, modality, status: "queued" });
    mediaJobs.watch(jobId);
  },
});
const runRecovery = new RunRecoveryView({
  messages,
  resume: (runId, confirmUnsafe, onAccepted) => agentRuns.resume(runId, confirmUnsafe, onAccepted),
});
const promptSubmission: PromptSubmissionController = new PromptSubmissionController({
  draft: () => composer.submission,
  peekAttachments: () => composer.peekPastedAttachments(),
  browserContext: () => inAppBrowser.agentContext(),
  consumeAttachments: (attachments) => { composer.consumePastedAttachments(attachments); },
  sessionId: () => projects.currentSessionId,
  isSessionCurrent: (sessionId) => projects.currentSessionId === sessionId,
  recoverDraft: (sessionId, content) => composer.recoverDraft(`session:${sessionId}`, content),
  onActiveRunConflict: (sessionId) => { void conversationSessions.reattachActiveRun(sessionId); },
  settings: () => ({
    routeId: composer.controls.routeId,
    effort: composer.controls.effort,
    maxTokens: composer.controls.maxTokens,
    temperature: composer.controls.temperature,
    accessMode: composer.controls.accessMode,
  }),
  ensureSession: (title, routeId) => conversationSessions.ensurePromptSession(title, routeId),
  openNewChat,
  clearDraft: (options) => composer.clearDraft(options),
  setDraft: (value) => composer.setDraft(value),
  resetWarmup: () => agentRuns.resetWarmup(),
  activeIntentId: () => executionIntents.activeId,
  detachIntent: (intentId) => executionIntents.detach(intentId),
  waitForIntent: (intentId) => executionIntents.waitForDeclaration(intentId),
  retireIntent: (intentId) => executionIntents.retire(intentId),
  releaseIntent: (intentId) => executionIntents.release(intentId),
  uploadAttachment: uploadChatAttachment,
  discardUploadedAttachment: (sessionId, artifactId) => artifactController.discardUpload(sessionId, artifactId),
  clearLanding: () => { if (messages.querySelector(".landing, .new-chat-landing")) messages.replaceChildren(); },
  appendUser: (content, attachments) => appendMessage("user", content, undefined, undefined, attachments),
  replaceUserAttachments: (message, attachments) => {
    const article = message.closest<HTMLElement>("article.message.user") ?? message;
    conversationMessages.replaceUserAttachments(article, attachments);
  },
  messageAttachments: (message) => messageActions.getAttachments(message.closest<HTMLElement>("article.message.user") ?? message),
  persistUserMessage: async (sessionId, content, clientMessageId, attachmentIds, includeRecentImageResult, runRequest) => {
    const response = await api(`/api/v1/sessions/${sessionId}/messages`, "POST", { text: content, clientMessageId, ...(attachmentIds?.length ? { attachmentIds } : {}), ...(includeRecentImageResult ? { includeRecentImageResult: true } : {}), ...(runRequest ? { runRequest } : {}) });
    const messageId = response.data?.id;
    if (typeof messageId !== "string" || !messageId) throw new Error("The host did not return a saved message id");
    return messageId;
  },
  appendSteer: (content) => activityTimeline.appendSteer(content),
  pushHistory: (content) => composer.pushHistory(content),
  addTokenEstimate: (content) => conversationContext.add(content),
  refreshContext: () => conversationContext.refresh(),
  refreshControls: refreshComposerState,
  runId: () => agentRuns.runId,
  submitMedia: async ({ routeId, clientRequestId, modality, operation, prompt, sessionId, size, seed, negativePrompt, lyrics, durationSeconds, fps, refs, executionIntentId, promptProvenance }) => {
    const response = await api("/api/v1/media/jobs", "POST", {
      routeId,
      clientRequestId,
      modality,
      params: {
        prompt,
        ...(operation !== undefined ? { operation } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(seed !== undefined ? { seed } : {}),
        ...(negativePrompt !== undefined ? { negativePrompt } : {}),
        ...(lyrics !== undefined ? { lyrics } : {}),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(fps !== undefined ? { fps } : {}),
        ...(refs && refs.length > 0 ? { refs } : {}),
      },
      sessionId,
      ...(executionIntentId ? { executionIntentId } : {}),
      ...(promptProvenance ? { promptProvenance } : {}),
    });
    return response.data as { id: string };
  },
  requestMediaPromptProposal: async ({ modality, operation, prompt, refs }, signal) => {
    try {
      if (signal?.aborted) return undefined;
      const response = await api("/api/v1/media/prompt-proposals", "POST", { modality, ...(operation ? { operation } : {}), prompt, ...(refs.length ? { refs } : {}) });
      if (signal?.aborted) return undefined;
      return (response.data ?? undefined) as MediaPromptProposal | undefined;
    } catch { return undefined; }
  },
  onMediaJobSubmitted: (jobId, modality) => {
    mediaJobFeed.render({ id: jobId, modality, status: "queued" });
    mediaJobs.watch(jobId);
  },
  showMediaCreation: ({ modality, operation, prompt, refs, referenceNames, requestProposal, submit, onCancel }) => {
    mediaCreationForm.show({ modality, ...(operation ? { operation } : {}), prompt, refs, ...(referenceNames ? { referenceNames } : {}), ...(requestProposal ? { requestProposal } : {}), onCreate: submit, ...(onCancel ? { onCancel } : {}) });
  },
  startRun: (request, onAccepted) => agentRuns.start(request, () => { if (projects.currentSessionId === request.sessionId) runRecovery.clear(); onAccepted(); }),
  beginStartup: (sessionId, intentId) => agentRuns.beginStartup(sessionId, intentId),
  steerRun: (content) => agentRuns.steer(content),
  showError: appendSystemOrReconnect,
  errorMessage,
});
sessionMessageQueue = new SessionMessageQueue({
  mount: composer.root,
  api,
  sessionId: () => projects.currentSessionId,
  settings: () => ({ routeId: composer.controls.routeId, effort: composer.controls.effort, maxTokens: composer.controls.maxTokens, temperature: composer.controls.temperature, accessMode: composer.controls.accessMode }),
  submit: (message, onAccepted, onRejected) => { void promptSubmission.submitQueued(message.text, { routeId: message.model, effort: message.effort, maxTokens: message.maxTokens, temperature: message.temperature, accessMode: message.accessMode }, `queued:${message.id}`, onAccepted, onRejected); },
  steer: (text) => promptSubmission.steer(text),
  isRunning: () => agentRuns.active,
  onError: (message) => showStatus(message, "error"),
});
const playbookWorkspace = new PlaybookWorkspaceController({
  page: playbookPage,
  list: element("playbook-list"),
  search: element("playbook-search") as HTMLInputElement,
  title: element("management-title"),
  description: element("management-description"),
  browser: element("management-browser"),
  editor: element("management-editor"),
  closeEditorButtons: [...document.querySelectorAll<HTMLButtonElement>("#close-management-editor, [data-close-management-editor]")],
  refresh: element("refresh-playbooks") as HTMLButtonElement,
  engineForm: element("engine-form") as HTMLFormElement,
  engineFolder: element("engine-folder") as HTMLSelectElement,
  engineDisplayName: element("engine-display-name") as HTMLInputElement,
  engineConnection: element("engine-connection") as HTMLSelectElement,
  engineRuntime: element("engine-runtime") as HTMLSelectElement,
  engineBaseUrl: element("engine-base-url") as HTMLInputElement,
  engineHealthPath: element("engine-health-path") as HTMLInputElement,
  engineCommand: element("engine-command") as HTMLInputElement,
  engineArguments: element("engine-arguments") as HTMLTextAreaElement,
  engineWorkingDirectory: element("engine-working-directory") as HTMLInputElement,
  engineRuntimeId: element("engine-runtime-id") as HTMLInputElement,
  engineManagedFields: element("engine-managed-fields"),
  engineRuntimeField: element("engine-runtime-field"),
  engineBaseUrlField: element("engine-base-url-field"),
  engineRuntimeIdField: element("engine-runtime-id-field"),
  engineEditorTitle: element("engine-editor-title"),
  recipeForm: element("recipe-form") as HTMLFormElement,
  recipePlaybookId: element("recipe-playbook-id") as HTMLInputElement,
  recipeId: element("recipe-id") as HTMLInputElement,
  recipeDisplayName: element("recipe-display-name") as HTMLInputElement,
  recipeAdapter: element("recipe-adapter") as HTMLInputElement,
  recipeModelId: element("recipe-model-id") as HTMLInputElement,
  recipeContextTokens: element("recipe-context-tokens") as HTMLInputElement,
  recipeConfiguration: element("recipe-configuration"),
  recipeEditorTitle: element("recipe-editor-title"),
  recipeEditorEyebrow: element("recipe-editor-eyebrow"),
  recipeEditorDescription: element("recipe-editor-description"),
  recipeRename: element("recipe-rename") as HTMLButtonElement,
  recipeIdentityFields: element("recipe-identity-fields"),
}, {
  api,
  reloadConfiguration: () => loadManagementConfiguration(true),
  showStatus,
  errorMessage,
  onRouteChange: (path) => appNavigation.rememberRoute("playbooks", path),
});
const connectionWorkspace = new ConnectionWorkspaceController({
  mount: workspace,
  bridge: window.fitz,
  api,
  reloadConfiguration: () => loadManagementConfiguration(false),
  updateRouteConfiguration: applyManagementRoute,
  updateCloudRouteConfiguration: applyCloudRoute,
  closePopovers,
  showStatus,
  errorMessage,
  onRouteChange: (path) => appNavigation.rememberRoute("connections", path),
});
const workspacePages = new WorkspacePageController({
  pages: {
    playbooks: playbookPage,
    connections: connectionWorkspace.root,
    plugins: pluginsPage,
    models: modelsPage,
    administration: administrationPage,
  },
  navigation: {
    playbooks: element("manage-playbooks"),
    connections: connectionsButton,
    plugins: pluginsButton,
    models: modelsButton,
    administration: administrationButton,
  },
  setConversationInert,
});
const pluginsPageController = new PluginsPageController({
  page: pluginsPage,
  api,
  openExternal: (url) => window.fitz.openExternal(url),
  showStatus,
  errorMessage,
});
const modelsPageController = new ModelsPageController({
  page: modelsPage,
  api,
  openExternal: (url) => window.fitz.openExternal(url),
  openPath: (path) => window.fitz.openPath(path),
  showStatus,
  errorMessage,
});
const messageActions: MessageActions = new MessageActions({
  canEdit: () => !agentRuns.active && !promptSubmission.admitting,
  onEditBlocked: () => showStatus("Wait for the current response before editing a message.", "error"),
  copyText: (text) => window.fitz.copyText(text),
  resend: (submission, article, originalText) => editUserMessage(submission, article, originalText),
  regenerate: (article) => regenerateAssistantResponse(article),
  onAttachmentError: (message) => showStatus(message, "error"),
});
const assistantPerformance = new AssistantPerformance({
  api,
  apply: (target, usage) => messageActions.setPerformance(target, usage),
});
const conversationMessages = new ConversationMessageFeed({
  messages,
  activity: activityTimeline,
  actions: messageActions,
  runActive: () => agentRuns.active,
  projectRoot: () => projects.activeWorkspaceRoot() ?? "",
  openAttachment: (attachment) => { void inspectorPanel.previewArtifact(attachment); },
  loadAttachmentPreview: async (attachment) => {
    if (!attachment.mimeType.startsWith("image/")) return undefined;
    const response = await window.fitz.request({ path: `/api/v1/artifacts/${encodeURIComponent(attachment.id)}/content`, responseType: "base64" });
    if (response.status < 200 || response.status >= 300) return undefined;
    return `data:${attachment.mimeType};base64,${response.body}`;
  },
});
const administrationPageController = new AdministrationPageController({
  sections: administrationPage,
  createUserForm: element("create-user-form") as HTMLFormElement,
  createUserName: element("create-user-name") as HTMLInputElement,
  adminUsers: element("admin-users"),
  toolPolicyForm: element("tool-policy-form") as HTMLFormElement,
  toolPolicySubjectType: element("tool-policy-subject-type") as HTMLSelectElement,
  toolPolicySubject: element("tool-policy-subject") as HTMLSelectElement,
  toolPolicyName: element("tool-policy-name") as HTMLInputElement,
  toolPolicyDecision: element("tool-policy-decision") as HTMLSelectElement,
  toolPolicies: element("tool-policies"),
  adminAuditEvents: element("admin-audit-events"),
  adminTrash: element("admin-trash"),
  adminSnapshots: element("admin-snapshots"),
  adminToolActions: element("admin-tool-actions"),
  emptyTrashButton: element("empty-trash-button") as HTMLButtonElement,
  gcRetentionButton: element("gc-retention-button") as HTMLButtonElement,
  emptyTrashConfirmation: element("empty-trash-confirmation"),
  emptyTrashConfirmationText: element("empty-trash-confirmation-text"),
  cancelEmptyTrash: element("cancel-empty-trash") as HTMLButtonElement,
  confirmEmptyTrash: element("confirm-empty-trash") as HTMLButtonElement,
  diagnosticGeneratedAt: element("diagnostic-generated-at"),
  diagnosticSummary: element("diagnostic-summary"),
  diagnosticMetrics: element("diagnostic-metrics"),
  diagnosticFailures: element("diagnostic-failures"),
  diagnosticExportStatus: element("diagnostic-export-status"),
  exportDiagnostics: element("export-diagnostics") as HTMLButtonElement,
  checkDesktopUpdate: element("check-desktop-update") as HTMLButtonElement,
  installDesktopUpdate: element("install-desktop-update") as HTMLButtonElement,
  desktopUpdateLabel: element("desktop-update-label"),
  desktopUpdateVersion: element("desktop-update-version"),
  desktopUpdateProgress: element("desktop-update-progress"),
  updateButton,
  storageSummary: element("storage-summary"),
  storageIssues: element("storage-issues"),
  storageBackups: element("storage-backups"),
  storageQuota: element("storage-quota") as HTMLInputElement,
  verifyStorage: element("verify-storage") as HTMLButtonElement,
  collectStorageGarbage: element("collect-storage-garbage") as HTMLButtonElement,
  createStorageBackup: element("create-storage-backup") as HTMLButtonElement,
  saveStorageQuota: element("save-storage-quota") as HTMLButtonElement,
  storageRestoreConfirmation: element("storage-restore-confirmation"),
  storageRestoreConfirmationText: element("storage-restore-confirmation-text"),
  cancelStorageRestore: element("cancel-storage-restore") as HTMLButtonElement,
  confirmStorageRestore: element("confirm-storage-restore") as HTMLButtonElement,
}, {
  api,
  bridge: window.fitz,
  isAdministrator: () => currentIsAdministrator,
  currentUserId: () => currentUserId,
  showStatus,
  errorMessage,
});
const hostingPageController = new HostingPageController({
  enabled: element("hosting-enabled") as HTMLInputElement,
  enableConfirmation: element("hosting-enable-confirmation"),
  cancelEnable: element("cancel-hosting-enable") as HTMLButtonElement,
  confirmEnable: element("confirm-hosting-enable") as HTMLButtonElement,
  stateLabel: document.getElementById("hosting-state-label") ?? undefined,
  stateMessage: document.getElementById("hosting-state-message") ?? undefined,
  copyUrl: element("copy-hosting-url") as HTMLButtonElement,
  repair: element("repair-hosting") as HTMLButtonElement,
  advancedStatus: element("hosting-advanced-status"),
  startAtLogin: element("hosting-start-at-login") as HTMLInputElement,
  configPath: element("hosting-config-path"),
  copyConfigPath: element("copy-config-path") as HTMLButtonElement,
  configJson: element("hosting-config-json") as HTMLTextAreaElement,
  reloadConfig: element("reload-hosting-config") as HTMLButtonElement,
  validateConfig: element("validate-hosting-config") as HTMLButtonElement,
  saveConfig: element("save-hosting-config") as HTMLButtonElement,
  configStatus: element("hosting-config-status"),
}, {
  api: createHostingPageClient(api),
  copyText: (value) => window.fitz.copyText(value),
  showStatus: (message, tone = "neutral") => showStatus(message, tone),
  errorMessage,
  onConfiguration: (configuration) => applyChatDefaults(configuration?.defaults),
});
const usagePageController = new UsagePageController({
  root: element("usage-dashboard"),
  api: createUsagePageClient(api),
  errorMessage,
});
const hostingPanels: Record<string, HTMLElement> = {
  "hosting-users-tab": element("hosting-users-panel"),
  "hosting-usage-tab": element("hosting-usage-panel"),
  "hosting-advanced-tab": element("hosting-advanced-panel"),
};
let activeHostingTab = "hosting-users-tab";
administrationLayout.onTabSelect((id) => {
  activeHostingTab = id;
  for (const [panelId, panel] of Object.entries(hostingPanels)) panel.hidden = panelId !== id;
  if (id === "hosting-usage-tab") void usagePageController.load();
  if (id === "hosting-advanced-tab") void Promise.all([administrationPageController.loadAdvanced(), hostingPageController.load()]);
});
element("refresh-administration").addEventListener("click", () => {
  if (activeHostingTab === "hosting-users-tab") void administrationPageController.loadUsers();
  else if (activeHostingTab === "hosting-usage-tab") void usagePageController.load();
  else void Promise.all([administrationPageController.loadAdvanced(), hostingPageController.load()]);
});
const conversationSessions: ConversationSessionController = new ConversationSessionController({
  api,
  projects: {
    get currentSessionId() { return projects.currentSessionId; },
    get currentProjectId() { return projects.currentProjectId; },
    get projects() { return projects.projects; },
    activeProject: () => projects.activeProject(),
    currentSessionRecord: () => {
      const session = projects.currentSessionRecord();
      return session && typeof session.routeId === "string" ? { routeId: session.routeId } : undefined;
    },
    setCurrentProject: (id) => projects.setCurrentProject(id),
    beginNewChat: () => projects.beginNewChat(),
    startSessionInProject: (projectId, session) => projects.startSessionInProject(projectId, session as Parameters<typeof projects.startSessionInProject>[1]),
    startChat: (session) => projects.startChat(session as Parameters<typeof projects.startChat>[0]),
  },
  sidebar: {
    ensureExpanded: (projectId) => projectSidebar.ensureExpanded(projectId),
    beginCreateProject: () => projectSidebar.beginCreateProject(),
  },
  workspace,
  messages,
  composer: {
    selectDraft: (scope, transfer) => composer.selectDraft(scope, transfer),
    resetContextStatus: () => composer.controls.resetContextStatus(),
    resetForNewChat: () => composer.controls.resetForNewChat(),
    setRoute: (routeId) => composer.controls.setRoute(routeId),
    enterNewChat: (projectName) => composer.enterNewChat(projectName),
    exitNewChat: () => composer.exitNewChat(),
    refreshBranches: () => composer.refreshBranches(),
    focus: () => composer.focus(),
  },
  inspector: { reset: () => inspectorPanel.reset(), setChat: (id) => inspectorPanel.setChat(id), setGeneratedFiles: (files) => inspectorPanel.setGeneratedFiles(files as Array<{ path: string; createdAt?: string }>) },
  context: {
    reset: () => conversationContext.reset(),
    restore: (tokens) => conversationContext.restore(tokens),
    refresh: () => conversationContext.refresh(),
  },
  recoverSubmission: (request) => { void agentRuns.start(request as Parameters<typeof agentRuns.start>[0]); },
  transcript: {
    restore: (entries, page) => conversationTranscript.restore(entries, page),
    eventSequenceForRun: (runId) => conversationTranscript.eventSequenceForRun(runId),
  },
  runs: {
    active: () => agentRuns.active,
    detach: () => agentRuns.detach(),
    attach: (state, afterSequence) => { void agentRuns.attach(state as Parameters<typeof agentRuns.attach>[0], afterSequence); },
  },
  recovery: { clear: () => runRecovery.clear(), show: (state) => runRecovery.show(state as Parameters<typeof runRecovery.show>[0]) },
  assistantPerformance: { reset: () => assistantPerformance.reset() },
  plan: {
    reset: () => agentPlanPanel.reset(),
    update: (plan) => agentPlanPanel.update(plan as Parameters<AgentPlanPanel["update"]>[0]),
  },
  mediaJobs: {
    reset: () => mediaJobs.reset(),
    watch: (jobId) => mediaJobs.watch(jobId),
    failureMessage: (jobId, fallback) => mediaJobs.failureMessage(jobId, fallback),
  },
  mediaFeed: { reset: () => mediaJobFeed.reset(), render: (job, failure, artifact) => mediaJobFeed.render(job, failure, artifact) },
  restoreMediaPromptReferences: (modality, enqueuedAt, attachments) => {
    conversationMessages.restoreLegacyMediaReferences(modality, enqueuedAt, attachments);
  },
  activity: {
    appendApproval: (approval) => activityTimeline.appendApproval(approval),
    finishWork: (completedAt, placement) => activityTimeline.finishWork(completedAt, placement),
  },
  artifacts: { load: () => artifactController.load() },
  showConversation: () => appNavigation.showConversation(),
  showStatus: (message, tone) => showStatus(message, tone),
  errorMessage,
  renderTree,
  showNewChatLanding,
  showLanding,
  prepareNewChat: () => connectionWorkspace.setConfiguration(managementConfiguration),
  refreshControls: refreshComposerState,
  resetWarmup: () => agentRuns.resetWarmup(),
  resetIntent: () => executionIntents.reset(),
  remember: (location) => appNavigation.remember(location),
  loadingMessage,
  appendSystem: appendSystemOrReconnect,
  messageQueue: { reset: () => sessionMessageQueue?.reset(), load: (sessionId) => sessionMessageQueue?.load(sessionId) ?? Promise.resolve(), dispatchNext: () => sessionMessageQueue?.dispatchNext() },
});
const appNavigation = new AppNavigationController({
  blocked: () => agentRuns.active,
  canOpenView: (view) => currentIsAdministrator || view === "connections",
  closePopovers,
  closeInspector: () => { inAppBrowser.close(); inspectorPanel.close(); },
  closeEditors: () => {
    playbookWorkspace.closeEditor(false);
    connectionWorkspace.closeEditor(false);
  },
  pages: workspacePages,
  navigation: {
    playbooks: element("manage-playbooks"),
    connections: connectionsButton,
    plugins: pluginsButton,
    models: modelsButton,
    administration: administrationButton,
  },
  management: {
    playbooks: {
      load: async () => { playbookWorkspace.showLoading(); await loadManagementConfiguration(true); },
      openRoute: (path) => playbookWorkspace.openRoute(path),
    },
    connections: {
      load: async () => { await loadManagementConfiguration(false); await connectionWorkspace.sync(false); },
      openRoute: (path) => connectionWorkspace.openRoute(path),
    },
    plugins: {
      load: async () => { pluginsPageController.showLoading(); await pluginsPageController.load(false); },
    },
    models: {
      load: async () => { modelsPageController.showLoading(); await modelsPageController.load(false); },
    },
    administration: {
      load: async () => { administrationPageController.showLoading(); await administrationPageController.loadUsers(); },
    },
  },
  replayConversation: async (location) => {
    const [kind, id] = location.path ?? [];
    const projectId = typeof location.context?.projectId === "string" ? location.context.projectId : undefined;
    if (kind === "new" && projectId) openNewChatForProject(projectId);
    else if (kind === "new") openNewChat();
    else if (kind === "session" && id) await projects.selectSession(id, true, projectId);
    else if (kind === "project" && id) await projects.selectProject(id);
  },
});
appNavigation.applyAvailability();
appNavigation.showConversation();
void initialize();
window.fitz.onHostReady(() => void initialize());

window.fitz.onNavigationCommand((command) => void appNavigation.navigate(command === "back" ? -1 : 1));
document.addEventListener("auxclick", (event) => {
  if (event.button !== 3 && event.button !== 4) return;
  event.preventDefault();
  if (inAppBrowser.visible) void window.fitz.browserAction(event.button === 3 ? "back" : "forward");
  else void appNavigation.navigate(event.button === 3 ? -1 : 1);
});
document.addEventListener("keydown", (event) => {
  if (event.ctrlKey && event.key.toLowerCase() === "n") { event.preventDefault(); openNewChat(); }
  if (event.ctrlKey && event.key.toLowerCase() === "b") { event.preventDefault(); toggleSidebar(); }
  if (event.ctrlKey && event.altKey && event.key.toLowerCase() === "r") { event.preventDefault(); if (shell.classList.contains("sidebar-collapsed")) toggleSidebar(); projectSidebar.beginRenameCurrentSession(); }
  if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "a") { event.preventDefault(); void projects.archiveCurrentTask(); }
  if (event.key === "Escape") { if (inAppBrowser.visible) inAppBrowser.close(); else if (playbookWorkspace.editorOpen) playbookWorkspace.closeEditor(); else if (connectionWorkspace.editorOpen) connectionWorkspace.closeEditor(); else closePopovers(); }
});

element("new-project").addEventListener("click", () => projectSidebar.beginCreateProject());
element("new-session").addEventListener("click", openNewChat);
element("new-standalone-chat").addEventListener("click", openNewChat);
element("manage-playbooks").addEventListener("click", () => void appNavigation.openManagement("playbooks"));
connectionsButton.addEventListener("click", () => void appNavigation.openManagement("connections"));
pluginsButton.addEventListener("click", () => void appNavigation.openManagement("plugins"));
modelsButton.addEventListener("click", () => void appNavigation.openManagement("models"));
administrationButton.addEventListener("click", () => void appNavigation.openManagement("administration"));
element("sidebar-menu").addEventListener("click", toggleSidebar);
element("navigate-back").addEventListener("click", () => void appNavigation.navigate(-1));
element("navigate-forward").addEventListener("click", () => void appNavigation.navigate(1));
for (const windowButton of document.querySelectorAll<HTMLButtonElement>("[data-window-action]")) {
  windowButton.addEventListener("click", () => {
    void window.fitz.windowAction(windowButton.dataset.windowAction as "minimize" | "maximize" | "close")
      .catch((error) => showStatus(errorMessage(error), "error"));
  });
}
inspectorArtifacts.addEventListener("click", () => inspectorPanel.toggle());
window.addEventListener("fitz:open-resource", (event) => {
  const reference = (event as CustomEvent<{ reference?: string }>).detail?.reference;
  if (!reference) return;
  if (/^https?:\/\//i.test(reference)) {
    if (document.documentElement.classList.contains("web-app")) void window.fitz.openExternal(reference);
    else { inspectorPanel.showBrowser(); void inAppBrowser.open(reference); }
  }
  else void inspectorPanel.inspect(reference);
});
element("context-add").addEventListener("click", () => artifactController.choose());
document.addEventListener("click", closePopovers);

async function initialize(): Promise<void> {
  return workspaceBootstrap.start();
}

async function loadLocalWorkspace(): Promise<void> {
  const health = await api("/health");
  assertHostContract(health);
  const identity = await api("/api/v1/me");
  currentIsAdministrator = identity.data?.authMode === "disabled" || identity.data?.user?.role === "administrator";
  appNavigation.applyAvailability();
  element("new-project").hidden = !currentIsAdministrator;
  await connectionWorkspace.sync(false);
  currentUserId = identity.data?.user?.id;
  engineState.textContent = health.engine?.state ?? "UNLOADED";
  routeState.textContent = composer.controls.routeLabel;
  setStatus(health.engine?.state ?? "Ready", "idle");
  await projects.load(undefined, undefined, !initialNavigationPending);
  sidebarActivity?.start();
  if (initialNavigationPending) {
    initialNavigationPending = false;
    openNewChat();
  }
  await loadManagementConfiguration(false);
  // The hosting switch now lives in the sidebar, so refresh its state on boot.
  if (currentIsAdministrator) void hostingPageController.load();
}

function reflectLocalHostState(snapshot: LocalHostBootstrapSnapshot): void {
  if (snapshot.state === "connecting" || snapshot.state === "retrying") {
    const retrying = snapshot.state === "retrying";
    engineState.textContent = "STARTING";
    setStatus(retrying ? "Restarting local services" : "Starting local services", "loading");
    if (!workspaceBootstrap.hasConnected) conversationLanding.showConnectionPending(retrying);
  } else if (snapshot.state === "offline") {
    console.warn("Local Fitz services are unavailable", snapshot.detail);
    engineState.textContent = "OFFLINE";
    setStatus("Host offline", "error");
    if (!workspaceBootstrap.hasConnected) conversationLanding.showConnectionFailure(snapshot.detail ?? "The local Fitz host did not respond.");
    window.fitz.rendererReady();
  } else if (snapshot.state === "ready") {
    window.fitz.rendererReady();
  }
  refreshComposerState();
}

function appendSystemOrReconnect(message: string): void {
  if (isTransientHostConnectionFailure(message)) {
    void workspaceBootstrap.reconnect();
    return;
  }
  appendMessage("system", message);
}

// Connections and chat resolve labels through one shared role formatter. Cloud
// roles are owned by cloudRoutes, not the host-owned routes array.
function rebuildRouteLabels(preferredRoute?: string): void {
  const options = textRouteOptions(managementConfiguration);
  if (!options.length) return;
  composer.controls.setRoutes(options, preferredRoute);
  routeState.textContent = composer.controls.routeLabel;
  refreshAgentTopology();
  conversationContext.refresh();
}

function refreshAgentTopology(): void {
  composer.controls.setAgentTopology(managementConfiguration?.agentTopologies?.[composer.controls.routeId]);
}

function renderTree(): void {
  const processingSessionIds = new Set(sidebarActivity?.processingSessionIds ?? []);
  // Keep the just-admitted selected run visible before the next durable queue
  // poll observes it. The queue remains the source of truth once a run is
  // detached or the user navigates to another chat.
  if (agentRuns.active && agentRuns.activeSessionId) processingSessionIds.add(agentRuns.activeSessionId);
  projectSidebar.render({ projects: projects.projects, sessionsByProject: projects.sessionsByProject, archivedSessionsByProject: projects.archivedSessionsByProject, chats: projects.chats, archivedChats: projects.archivedChats, currentProjectId: projects.currentProjectId, currentSessionId: projects.currentSessionId, processingSessionIds, newChat: conversationSessions.newChat });
  updateTitles();
}

/** Starts a standalone chat with no project attached (top "new chat" icon, Ctrl+N, File > New chat). */
function openNewChat(): void { conversationSessions.beginNewChat(false); }

function openNewChatForProject(id: string): void { conversationSessions.openNewChatForProject(id); }

function showNewChatLanding(): void {
  executionIntents.reset();
  mediaCreationForm.dismiss();
  conversationLanding.showNewChat();
}

function openProjectWorktreeSetup(id: string): void { openNewChatForProject(id); composer.openWorktreeSetup(); }

async function copyValue(value: string, message: string): Promise<void> {
  try { await window.fitz.copyText(value); showStatus(message, "success"); }
  catch (error) { showStatus(errorMessage(error), "error"); }
}

function setConversationInert(inert: boolean): void {
  if (inert) {
    composer.closePopovers();
    agentPlanPanel.reset();
  }
  composer.root.hidden = inert;
  for (const area of [workspaceHeader, messages, composer.root]) {
    area.toggleAttribute("inert", inert);
    area.setAttribute("aria-hidden", String(inert));
  }
}

async function loadManagementConfiguration(renderPage: boolean): Promise<ManagementConfiguration | undefined> {
  try {
    const firstConfiguration = !managementConfiguration;
    managementConfiguration = currentIsAdministrator
      ? parseManagementConfiguration(await hostApi.request<unknown>("/api/v1/management/status"))
      : parsePublicConfiguration(await hostApi.request<unknown>("/api/v1/configuration"));
    applyChatDefaults(managementConfiguration.chatDefaults);
    conversationContext.refresh();
    connectionWorkspace.setConfiguration(managementConfiguration);
    rebuildRouteLabels();
    if (firstConfiguration && conversationSessions.newChat) composer.controls.resetForNewChat();
    playbookWorkspace.setConfiguration(managementConfiguration);
    if (renderPage) playbookWorkspace.render();
  } catch (error) {
    if (renderPage) playbookWorkspace.showUnavailable(errorMessage(error));
  }
  return managementConfiguration;
}

function applyChatDefaults(defaults: ChatDefaults | undefined): void {
  const route = typeof defaults?.route === "string" ? defaults.route : "default";
  const effort = defaults?.effort === "light" || defaults?.effort === "high" ? defaults.effort : "normal";
  composer.controls.setDefaults(route, effort);
}

function applyManagementRoute(routeId: string, route: Json | undefined): void {
  if (!managementConfiguration) return;
  const routes = (managementConfiguration.routes ?? []).filter((item: Json) => item.id !== routeId);
  if (route) routes.push(parseManagementRoute(route));
  managementConfiguration = { ...managementConfiguration, routes };
  conversationContext.refresh();
  rebuildRouteLabels();
  playbookWorkspace.setConfiguration(managementConfiguration);
}

function applyCloudRoute(role: "smart" | "fast", recipeId: string | undefined): void {
  if (!managementConfiguration) return;
  managementConfiguration = {
    ...managementConfiguration,
    cloudRoutes: { ...(managementConfiguration.cloudRoutes ?? {}), [role]: recipeId },
  };
  rebuildRouteLabels();
  connectionWorkspace.setConfiguration(managementConfiguration);
}


async function updateSessionBinding(): Promise<void> {
  const session = projects.currentSessionRecord();
  if (!session || !composer.controls.routeId) return;
  try {
    const response = await api(`/api/v1/sessions/${session.id}`, "PATCH", { routeId: composer.controls.routeId });
    Object.assign(session, response.data);
  } catch (error) { showStatus(errorMessage(error), "error"); }
}

function handleRouteChange(): void {
  routeState.textContent = composer.controls.routeLabel;
  refreshAgentTopology();
  agentRuns.resetWarmup();
  // Route selection is part of the semantic intent fingerprint. Re-point a
  // pending preparation immediately even when the draft text itself did not
  // change.
  if (!composer.submission.mediaCommand) executionIntents.scheduleChat(composer.value, composer.controls.routeId);
  if (projects.currentSessionId) void updateSessionBinding();
  conversationContext.refresh();
}

function closePopovers(): void {
  overlayHost.closeAll();
  composer.closePopovers();
  projectSidebar.resetMenuToggles();
}

async function sendPrompt(submittedContent?: string | ComposerSubmission, existingUserMessage?: HTMLElement, persistedMessageId?: string): Promise<void> {
  await promptSubmission.submit(submittedContent, existingUserMessage, persistedMessageId);
}

function scheduleQueueRefresh(): void {
  if (queueRefreshTimer) clearTimeout(queueRefreshTimer); queueRefreshTimer = undefined;
  if (!inspectorPanel.isOpen) return;
  void agentQueue.refresh().finally(() => { if (inspectorPanel.isOpen) queueRefreshTimer = setTimeout(scheduleQueueRefresh, 1_000); });
}

function showLanding(hasTask = false): void {
  conversationLanding.showHome(hasTask);
}

function appendMessage(role: string, text: string, createdAt?: string, runId?: string, attachments: readonly MessageAttachment[] = [], metadata?: { id?: string; sequence?: number; requestId?: string; document?: ChatContentDocument }): HTMLElement {
  const content = conversationMessages.append(role, text, createdAt, attachments, metadata);
  if (role === "assistant" && runId) {
    const article = content.closest<HTMLElement>("article.message");
    if (article) article.dataset.runId = runId;
    assistantPerformance.track(content, runId, createdAt, metadata?.requestId, Boolean(metadata?.id));
  }
  return content;
}

async function openChatArtifact(artifactId: string): Promise<void> {
  const artifact = await findChatArtifact(artifactId);
  if (!artifact) { showStatus("This artifact is no longer available.", "error"); return; }
  await inspectorPanel.previewArtifact(artifact);
}

async function resolveChatMedia(reference: string, kind: "image" | "audio" | "video"): Promise<string | undefined> {
  const artifactId = reference.match(/^artifact:\/\/([^/?#]+)/i)?.[1];
  if (artifactId) {
    const artifact = await findChatArtifact(artifactId);
    if (!artifact || String(artifact.kind ?? "") !== kind) return undefined;
    const response = await window.fitz.request({ path: `/api/v1/artifacts/${encodeURIComponent(artifactId)}/content`, responseType: "base64" });
    if (response.status < 200 || response.status >= 300) return undefined;
    return `data:${String(artifact.mimeType ?? `${kind}/*`)};base64,${response.body}`;
  }
  const projectRoot = projects.activeWorkspaceRoot();
  if (!projectRoot) return undefined;
  const preview = await window.fitz.previewResource({ projectRoot, reference, searchRoots: chatFileSearchRoots() });
  if (preview.kind !== kind || !preview.base64 || !preview.mimeType) return undefined;
  return `data:${preview.mimeType};base64,${preview.base64}`;
}

async function findChatArtifact(artifactId: string): Promise<Json | undefined> {
  const local = artifactController.artifact(artifactId);
  if (local) return local;
  const sessionId = projects.currentSessionId;
  if (!sessionId) return undefined;
  const response = await api(`/api/v1/sessions/${encodeURIComponent(sessionId)}/artifacts`);
  return Array.isArray(response.data) ? response.data.find((candidate: Json) => String(candidate.id ?? "") === artifactId) : undefined;
}

function chatFileSearchRoots(): string[] {
  const primary = projects.activeWorkspaceRoot();
  const sessionRoot = projects.sessionWorkspaceRoot();
  return [...new Set([
    ...(sessionRoot && sessionRoot !== primary ? [sessionRoot] : []),
    ...activityTimeline.searchRoots(),
  ])];
}

async function regenerateAssistantResponse(article: HTMLElement): Promise<void> {
  if (agentRuns.active || promptSubmission.admitting) { showStatus("Wait for the current response before regenerating.", "error"); return; }
  const mediaJobId = article.dataset.mediaRegenerateJobId;
  if (mediaJobId) { await mediaJobFeed.regenerate(mediaJobId); return; }
  const sessionId = projects.currentSessionId;
  const runId = article.dataset.runId;
  if (!sessionId || !runId) { showStatus("This response cannot be regenerated.", "error"); return; }
  let userArticle: HTMLElement | null = article.previousElementSibling as HTMLElement | null;
  while (userArticle && !userArticle.matches("article.message.user")) userArticle = userArticle.previousElementSibling as HTMLElement | null;
  if (!userArticle) { showStatus("Load the original prompt before regenerating this response.", "error"); return; }
  try {
    const request = { runId } satisfies RegenerateAssistantTurnRequest;
    const response = await hostApi.request<ApiData<RegeneratedAssistantTurn>>(`/api/v1/sessions/${sessionId}/regenerate`, "POST", request);
    if (projects.currentSessionId !== sessionId) return;
    const prompt = response.data.prompt.trim();
    if (!prompt) throw new Error("The original prompt is unavailable");
    const promptSequence = Number(response.data.sequence);
    if (!Number.isSafeInteger(promptSequence) || promptSequence < 1 || promptSequence >= Number.MAX_SAFE_INTEGER) throw new Error("The regenerated transcript position is unavailable");
    const retainedContextTokens = Number(response.data.estimatedContextTokens);
    if (!Number.isFinite(retainedContextTokens) || retainedContextTokens < 0) throw new Error("The regenerated context estimate is unavailable");
    userArticle = findDurableUserArticle(messages, article, runId, {
      messageId: response.data.messageId,
      sequence: promptSequence,
      prompt,
    }) ?? userArticle;
    userArticle.dataset.transcriptId = response.data.messageId;
    userArticle.dataset.transcriptSequence = String(promptSequence);
    let next = userArticle.nextElementSibling;
    while (next) { const remove = next; next = next.nextElementSibling; remove.remove(); }
    conversationTranscript.truncateFrom(promptSequence + 1);
    activityTimeline.clear();
    agentPlanPanel.reset();
    conversationContext.recalibrate(retainedContextTokens);
    await sendPrompt(prompt, userArticle, response.data.messageId);
  } catch (error) { showStatus(errorMessage(error), "error"); }
}

async function editUserMessage(submission: EditMessageSubmission, article: HTMLElement, originalText: string): Promise<void> {
  const uploaded: MessageAttachment[] = [];
  let replacementCommitted = false;
  const sessionId = projects.currentSessionId;
  try {
    if (agentRuns.active || promptSubmission.admitting) throw new Error("Wait for the current response before editing a message.");
    if (!sessionId) throw new Error("This message is not attached to a session.");
    for (const attachment of submission.newAttachments) {
      uploaded.push(await uploadChatAttachment(sessionId, attachment));
    }
    const attachments = [...submission.retainedAttachments, ...uploaded];
    const request: EditUserTurnRequest = {
      text: submission.text,
      originalText,
      ...(article.dataset.transcriptId ? { messageId: article.dataset.transcriptId } : {}),
      ...(article.dataset.transcriptSequence ? { sequence: Number(article.dataset.transcriptSequence) } : {}),
      attachmentIds: attachments.map((attachment) => attachment.id),
    };
    const response = await hostApi.request<ApiData<EditedUserTurn>>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/edit`, "POST", request);
    if (projects.currentSessionId !== sessionId) return;
    const editSequence = Number(response.data.sequence);
    if (!Number.isSafeInteger(editSequence) || editSequence < 0) throw new Error("The edited transcript position is unavailable");
    const retainedContextTokens = Number(response.data.estimatedContextTokens);
    if (!Number.isFinite(retainedContextTokens) || retainedContextTokens < 0) throw new Error("The edited context estimate is unavailable");
    replacementCommitted = true;
    mediaCreationForm.dismiss();
    article.dataset.transcriptId = response.data.messageId;
    article.dataset.transcriptSequence = String(editSequence);
    conversationMessages.replaceUserAttachments(article, response.data.attachments);
    let next = article.nextElementSibling;
    while (next) { const remove = next; next = next.nextElementSibling; remove.remove(); }
    conversationTranscript.truncateFrom(editSequence);
    activityTimeline.clear();
    agentPlanPanel.reset();
    conversationContext.recalibrate(retainedContextTokens);
    // The replacement user turn is durable now. Close its editor while the
    // engine prepares; the run follows in the background.
    void sendPrompt(submission.text, article, response.data.messageId).catch((error) => {
      showStatus(errorMessage(error), "error");
    });
    if (submission.text) composer.pushHistory(submission.text);
  } catch (error) {
    if (!replacementCommitted && sessionId) await Promise.allSettled(uploaded.map((attachment) => artifactController.discardUpload(sessionId, attachment.id)));
    showStatus(errorMessage(error), "error");
    throw error;
  }
}

async function uploadChatAttachment(sessionId: string, attachment: PastedAttachment): Promise<MessageAttachment> {
  const artifact = attachment.file
    ? await artifactController.uploadFile(sessionId, attachment.file)
    : await artifactController.uploadData(sessionId, {
        name: attachment.name,
        mimeType: attachment.mimeType,
        contentBase64: attachment.dataUrl?.split(",")[1] ?? "",
      });
  return {
    id: String(artifact.id),
    name: String(artifact.name ?? attachment.name),
    mimeType: String(artifact.mimeType ?? attachment.mimeType),
    kind: String(artifact.kind ?? attachment.kind),
    ...(Number.isFinite(Number(artifact.byteSize)) ? { byteSize: Number(artifact.byteSize) } : {}),
  };
}

function appendCommentary(text: string, createdAt?: string): HTMLElement {
  return conversationMessages.appendCommentary(text, createdAt);
}

function appendChangeSummary(files: Array<{ path: string; action: "edited" | "created" }>): void {
  conversationMessages.appendChangeSummary(files);
}

function refreshComposerState(): void {
  sessionMessageQueue?.refresh();
  const ready = Boolean(workspaceBootstrap?.isReady && (projects.currentSessionId || conversationSessions.newChat) && composer.controls.routeId && !conversationSessions.restoring);
  artifactController.setEnabled(Boolean(projects.currentSessionId));
  // The attach button also unlocks in a new chat so files can be staged for the first message.
  composer.setState({ ready, running: agentRuns.active, generating: mediaJobs.active, hasSession: Boolean(projects.currentSessionId || conversationSessions.newChat) });
}

function refreshAgentRunState(): void {
  refreshComposerState();
  renderTree();
  void sidebarActivity?.refresh();
}

function updateTitles(): void {
  const project = projects.activeProject();
  const session = projects.currentSessionRecord();
  projectTitle.textContent = project?.name ?? "Fitz Harness";
  taskTitle.textContent = session?.title ?? "";
  taskTitle.hidden = !session;
}

function toggleSidebar(): void { adaptiveWorkspace?.toggleSidebar(); inAppBrowser.syncBounds(); closePopovers(); }

function setStatus(text: string, state: string): void { composer.setStatus(text, state); }
function showStatus(text: string, tone: ActionStatusTone): void { actionStatus.show(text, tone); }
function panelEmpty(text: string): HTMLElement { return textBlock("panel-empty", text); }
function loadingMessage(text: string): HTMLElement { return textBlock("panel-empty", text); }
function errorMessage(error: unknown): string { return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+':\s*Error:\s*/i, ""); }
