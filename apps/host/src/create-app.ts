import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { homedir, hostname } from "node:os";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { FakeEngineAdapter } from "@fitz/inference-core/testing";
import {
  type EngineAdapter,
  type MediaEngineAdapter,
  EngineAdapterRegistry,
  InferenceAdmissionError,
  InferenceScheduler,
  LifecycleEventBus,
  LifecycleManager,
  GpuThermalGuard,
  RouteNotFoundError,
  RouteResolver,
  ResourceGovernor,
  SystemResourceMonitor,
  type InferenceSchedulerOptions,
  type ResourceMonitor,
  type ResourcePolicy,
} from "@fitz/inference-core";
import {
  HOST_CONTRACT_VERSION,
  LOCAL_MAIN_CONTEXT_TOKENS,
  LOCAL_WORKER_CONTEXT_TOKENS,
  PROTOCOL_VERSION,
  type AgentRunRequest,
  resolveExecutionResidencyPolicy,
  type AgentEffort,
  type AgentTopologyPresentation,
  type ExecutionResidencyPolicyOverrides,
  type Recipe,
  type SpeculativeDrafter,
  type Route,
  type SessionQueryService,
} from "@fitz/protocol";
import { MetricsRegistry, redactSecrets } from "@fitz/observability";
import { SecurityPolicyError, SecurityService, type AuthenticatedPrincipal } from "@fitz/security";
import { ArtifactRepository, MemoryBlobStore, SqliteSessionQueryService, SqliteStore, type StorageDurabilityService } from "@fitz/storage";
import { DEFAULT_RECIPES, DEFAULT_ROUTES } from "./defaults.js";
import type { ModelCatalogService } from "./model-catalog.js";
import type { NInferRuntimeManager } from "./ninfer-runtime.js";
import { AgentRunCoordinator } from "./agent-runs.js";
import { MediaJobCoordinator } from "./media-jobs.js";
import type { AgentRuntime } from "@fitz/agent-core";
import type { PiPackageService } from "@fitz/agent-pi";
import { ContextManager } from "@fitz/context";
import { OpenAICompatibleEngineAdapter } from "@fitz/adapter-openai-compatible";
import {
  FalProvider,
  MediaProviderRegistry,
  OpenAICompatibleMediaProvider,
  ReplicateProvider,
} from "@fitz/media-providers";
import { MediaProviderEngineAdapter } from "./media-provider-adapter.js";
import type { AgentSafetyService } from "./agent-safety/index.js";
import { createTranscriptMessageHydrator, registerAgentRoutes, resumeHostRestartedRuns, type HostRestartRecoveryResult } from "./agent-routes.js";
import { registerMediaRoutes } from "./media-routes.js";
import { registerJobRoutes } from "./job-routes.js";
import { registerWorkspaceRoutes } from "./workspace-routes.js";
import { classifyHostError } from "./host-error.js";
import { registerOpenAIRoutes } from "./openai-routes.js";
import { registerCatalogRoutes } from "./catalog-routes.js";
import type { CustomToolSummary } from "./custom-tools.js";
import { registerRuntimeAdministrationRoutes } from "./runtime-administration-routes.js";
import { registerStorageRoutes } from "./storage-routes.js";
import { registerSecurityAdministrationRoutes } from "./security-administration-routes.js";
import { registerSafetyAdministrationRoutes } from "./safety-administration-routes.js";
import { registerHostingRoutes } from "./hosting-routes.js";
import type { HostingService } from "./hosting-service.js";
import { discardLegacyConsumerConnections, ensureRecipeExecutionClasses, registerConsumerConnectionRoutes } from "./consumer-connection-routes.js";
import {
  ensureMediaRoutes,
  MEDIA_ROUTE_IDS,
  registerModelManagementRoutes,
  scanEngineFolders,
} from "./model-management-routes.js";
import { CHAT_ROUTE_IDS, hasCloudRouteBinding, LOCAL_OWNER_ID, UserRouteResolver } from "./user-route-resolver.js";
import { contextTokensForAgentRequest } from "./route-context.js";
import { CLOUD_SUBAGENT_EFFORT_BUDGETS } from "./agent-effort-policy.js";
import { ConversationTurnService } from "./conversation-turns.js";
import { ExecutionIntentManager } from "./execution-intents.js";
import { registerExecutionIntentRoutes } from "./execution-intent-routes.js";
import { MediaPromptProposalService } from "./media-prompt-proposals.js";
import { WebInviteService } from "./web-invites.js";

export { ensureMediaRoutes } from "./model-management-routes.js";

export interface CreateHostOptions {
  store?: SqliteStore;
  fakeAdapter?: FakeEngineAdapter;
  adapters?: Array<EngineAdapter | MediaEngineAdapter>;
  initialRecipes?: Recipe[];
  initialRoutes?: Route[];
  resourceMonitor?: ResourceMonitor;
  resourcePolicy?: Partial<ResourcePolicy>;
  thermalGuard?: GpuThermalGuard;
  /** Central semantic execution-residency rules. */
  residencyPolicy?: ExecutionResidencyPolicyOverrides;
  logger?: boolean;
  adminToken?: string;
  authMode?: "disabled" | "required";
  authPepper?: string;
  internalAgentToken?: string;
  /** Ephemeral credential accepted only by the dev supervisor shutdown route. */
  devSessionToken?: string;
  security?: SecurityService;
  agentRuntime?: AgentRuntime;
  /** Maximum number of whole agent turns admitted at once (running + queued). */
  agentQueueCapacity?: number;
  /** Independent Pi state machines allowed at once. Local inference overlaps
   * only when the active recipe explicitly declares batching capacity. */
  agentConcurrency?: number;
  /** Prevent one authenticated user from occupying every agent state machine. */
  agentConcurrencyPerOwner?: number;
  /** Bounded inference-lane capacities. Production defaults are intentionally
   * conservative; tests and managed deployments may lower them explicitly. */
  schedulerOptions?: InferenceSchedulerOptions;
  contextManager?: ContextManager;
  hostingService?: HostingService;
  localPort?: number;
  engineRoot?: string;
  /** Bounded await for the synchronous image gateway (default 120 s, §5.8). */
  mediaImageTimeoutMs?: number;
  piPackages?: PiPackageService;
  modelCatalog?: ModelCatalogService;
  /** Reconciles canonical filesystem model registrations into the live index. */
  reconcileLocalModels?: (routes: RouteResolver) => void;
  /** Lists auxiliary drafter artifacts for the recipe editor without turning
   * them into standalone recipes or routes. */
  listSpeculativeDrafters?: () => SpeculativeDrafter[];
  /** Projects the host's in-process custom agent tools for the Plugins page. */
  listCustomTools?: () => CustomToolSummary[];
  ninferRuntime?: NInferRuntimeManager;
  /** The host safety layer (policy engine, snapshots, trash, redaction). Optional so tests can run without it. */
  safety?: AgentSafetyService;
  /** Shared read-only session query service used by routes and the agent runtime. */
  sessionQuery?: SessionQueryService;
  artifacts?: ArtifactRepository;
  /** Creates the durable scratch directory owned by a new chat. */
  sessionWorkspaceRoot?: (sessionId: string) => string;
  /** Working directory used by standalone chats created before scratch roots were persisted. */
  legacyStandaloneWorkspaceRoot?: string;
  /** Root of the built desktop renderer (apps/desktop/dist). When set, the host
   * serves the web UI at / so the same GUI runs in a browser. */
  webUiRoot?: string;
  /** Automatically continue safe agent runs interrupted by an unexpected host
   * restart. Review-required checkpoints remain manual-only. */
  autoResumeHostRestarts?: boolean;
  /** Coordinated database/artifact backup, restore, and storage maintenance. */
  storageDurability?: StorageDurabilityService;
  /** Releases the dedicated local inference appliance after all engine
   * instances have stopped. Used by the desktop hosting-plane lifecycle. */
  releaseLocalRuntime?: (reason: string) => Promise<void>;
}

export interface HostRuntime {
  app: FastifyInstance;
  store: SqliteStore;
  routes: RouteResolver;
  events: LifecycleEventBus;
  lifecycle: LifecycleManager;
  scheduler: InferenceScheduler;
  agentRuns: AgentRunCoordinator;
  mediaJobs: MediaJobCoordinator;
  executionIntents: ExecutionIntentManager;
  context: ContextManager;
  metrics: MetricsRegistry;
  security?: SecurityService;
  fakeAdapter?: FakeEngineAdapter;
  safety?: AgentSafetyService;
  sessionQuery: SessionQueryService;
  artifacts: ArtifactRepository;
  storageDurability?: StorageDurabilityService;
  /** Completes once optional safe host-restart continuations have been queued. */
  hostRestartRecovery: Promise<HostRestartRecoveryResult>;
}

export function createHost(options: CreateHostOptions = {}): HostRuntime {
  const app = Fastify({
    logger: options.logger
      ? {
          level: "info",
          redact: {
            paths: [
              "req.headers.authorization",
              "req.headers.cookie",
              "req.headers.x-fitz-admin-token",
              "request.headers.authorization",
            ],
            censor: "[REDACTED]",
          },
        }
      : false,
    // JSON body limit: must fit the largest artifact (5 MB) as padded base64 plus envelope.
    bodyLimit: 8 * 1024 * 1024,
  });
  // Large local media references bypass the JSON/base64 boundary. The route
  // streams this body directly into the artifact repository, whose own limit
  // remains the authoritative byte-count check even without Content-Length.
  app.addContentTypeParser("application/x-fitz-artifact", (_request, payload, done) => done(null, payload));
  const store = options.store ?? SqliteStore.memory();
  const artifacts = options.artifacts ?? new ArtifactRepository(store, new MemoryBlobStore());
  const storageDurability = options.storageDurability;
  const sessionQuery = options.sessionQuery ?? new SqliteSessionQueryService(store, { artifacts });
  const authMode = options.authMode ?? "disabled";
  const security = options.security ?? (authMode === "required" ? new SecurityService(store, options.authPepper ?? "") : undefined);
  // When set, the host serves the built desktop renderer (the same GUI) at /
  // so the app also runs in a web browser. Static UI paths are exempt from the
  // device-token gate: the browser obtains its token via the API after load.
  const webUiRoot = options.webUiRoot ? resolve(options.webUiRoot) : undefined;
  const webInvites = webUiRoot && security ? new WebInviteService(store, security) : undefined;
  const isWebUiPath = (method: string, pathname: string): boolean => webUiRoot !== undefined
    && (method === "GET" || method === "HEAD")
    && (pathname === "/" || isWebUiAssetPath(pathname));
  const fakeAdapter = options.adapters ? options.fakeAdapter : (options.fakeAdapter ?? new FakeEngineAdapter());
  const configuredAdapters = options.adapters
    ?? (fakeAdapter ? [fakeAdapter, new OpenAICompatibleEngineAdapter()] : [new OpenAICompatibleEngineAdapter()]);
  const supportedAdapterIds = new Set(configuredAdapters.map((adapter) => adapter.id));
  const recoveredInterruptedRequests = store.recoverInterruptedRequests();
  const recoveredGpuWork = store.recoverInterruptedGpuWork();
  const recoveredInferenceEvidence = store.recoverInterruptedInferenceEvidence();
  const recoveredAgentRuns = store.recoverInterruptedAgentRuns();
  const recoveredToolApprovals = store.recoverInterruptedToolApprovals();
  const recoveredMediaJobs = store.recoverInterruptedMediaJobs();
  seedDefaults(
    store,
    options.initialRecipes ?? DEFAULT_RECIPES,
    options.initialRoutes ?? DEFAULT_ROUTES,
  );
  // Local registrations materialize in reconcileRecipeCatalog below; the
  // Default is required only once they have.
  ensureDefaultRoute(store, options.initialRecipes ?? DEFAULT_RECIPES, options.initialRoutes ?? DEFAULT_ROUTES, supportedAdapterIds, true);
  for (const retiredRouteId of ["fast", "smart", "subagent"]) store.deleteRoute(retiredRouteId);
  discardLegacyConsumerConnections(store);
  discardLegacyRecipeAgentTopologies(store);
  const configuredEngineRoot = options.engineRoot ?? join(homedir(), ".llm", "engines");
  const routes = new RouteResolver(
    store.listRoutes(),
    store.listRecipes(),
  );
  const reconcileRecipeCatalog = () => {
    options.reconcileLocalModels?.(routes);
    // Reconciliation may dematerialize the selected model after its payload was
    // removed. Preserve the one-Default invariant with the engine mode's valid
    // seed rather than leaving a dangling assignment or crashing the host.
    ensureDefaultRoute(store, options.initialRecipes ?? DEFAULT_RECIPES, options.initialRoutes ?? DEFAULT_ROUTES, supportedAdapterIds);
    const reconciledDefault = store.listRoutes().find((route) => route.id === "default")!;
    const reconciledDefaultRecipe = store.listRecipes().find((recipe) => recipe.id === reconciledDefault.recipeId)!;
    routes.upsertRecipe(reconciledDefaultRecipe);
    routes.upsertRoute(reconciledDefault);
  };
  reconcileRecipeCatalog();
  ensureRecipeExecutionClasses(store);
  const userRoutes = new UserRouteResolver(store, routes);
  ensureMediaRoutes(store, routes);
  const events = new LifecycleEventBus(1_000, store.latestLifecycleSequence());
  // Provider templates register a thin MediaProviderEngineAdapter per template
  // (id = template id), so media recipes resolve in the same adapter registry
  // as local media engines (§5.7).
  const mediaProviders = new MediaProviderRegistry([
    new OpenAICompatibleMediaProvider(),
    new FalProvider(),
    new ReplicateProvider(),
  ]);
  const providerAdapters = mediaProviders.list().map((provider) => new MediaProviderEngineAdapter(provider));
  // Engine-mode adapters are additive. Every real server mode supplies an
  // explicit local/chat adapter list, but connection-backed media recipes still
  // need the three provider-template adapters. Treating `options.adapters` as a
  // replacement made fal/Replicate/openai-media configurable in the UI while
  // leaving the packaged host unable to execute them.
  const configuredAdapterIds = new Set(configuredAdapters.map((adapter) => adapter.id));
  const adapterList = [
    ...configuredAdapters,
    ...providerAdapters.filter((adapter) => !configuredAdapterIds.has(adapter.id)),
  ];
  const adapters = new EngineAdapterRegistry(adapterList);
  // Startup: cancel provider-side jobs orphaned by a crash (best-effort, async).
  // Only provider adapters are safe to `start()` at boot — local engine
  // `start()` would spawn processes (design doc §5.3 restart recovery).
  cancelOrphanedProviderJobs(store, routes, adapters);
  const resources = new ResourceGovernor(
    options.resourceMonitor ?? new SystemResourceMonitor(),
    options.resourcePolicy,
  );
  const residencyPolicy = resolveExecutionResidencyPolicy(options.residencyPolicy);
  // Filled after the scheduler and intent manager exist so lifecycle
  // eviction recovery uses the normal priority-aware queue.
  let restoreDefaultAfterResidency: (() => Promise<void>) | undefined;
  const lifecycle = new LifecycleManager({
    adapters,
    events,
    resources,
    ...(options.thermalGuard ? { thermalGuard: options.thermalGuard } : {}),
    residencyPolicy,
    onResidencyExpired: async () => { await restoreDefaultAfterResidency?.(); },
  });
  const metrics = new MetricsRegistry();
  const scheduler = new InferenceScheduler(routes, lifecycle, events, {
    ...options.schedulerOptions,
    onLocalRecoveryNeeded: async () => { await restoreDefaultAfterResidency?.(); },
    // One local model remains resident. Recipes opt into small batched
    // generation through maxConcurrentGenerations; other engines stay serial.
    gpuConcurrency: options.schedulerOptions?.gpuConcurrency ?? 3,
    // High Smart may dispatch six Fast workers and two Smart peers together.
    cloudConcurrency: options.schedulerOptions?.cloudConcurrency ?? 8,
    recordUsage: async (record) => {
      store.recordRequestUsage(record);
      metrics.observeRequestUsage(record);
      await options.schedulerOptions?.recordUsage?.(record);
    },
    recordEvidence: (record) => {
      store.recordInferenceEvidence(record);
      options.schedulerOptions?.recordEvidence?.(record);
    },
    recordEvidenceDeltas: async (records) => {
      store.recordInferenceEvidenceDeltas(records);
      await options.schedulerOptions?.recordEvidenceDeltas?.(records);
    },
  });
  const resolveIntentRoute = (routeId: string, ownerUserId?: string) => {
    try { return userRoutes.resolve(routeId, ownerUserId ?? LOCAL_OWNER_ID); }
    catch (error) {
      if (!(error instanceof RouteNotFoundError)) throw error;
      return routes.resolve(routeId);
    }
  };
  const executionIntents = new ExecutionIntentManager({ scheduler, lifecycle, resolveRoute: resolveIntentRoute, residencyPolicy });
  restoreDefaultAfterResidency = () => executionIntents.restoreDefaultIfSafe();
  const agentRuns = new AgentRunCoordinator(
    store,
    scheduler,
    options.agentRuntime,
    options.safety ? () => options.safety!.collect().then(() => undefined) : undefined,
    options.agentQueueCapacity,
    options.agentConcurrency,
    options.agentConcurrencyPerOwner,
    (intentId) => executionIntents.getPriority(intentId),
  );
  const unsubscribeAgentModelRequests = events.subscribe((event) => {
    if (event.type === "request.startup.updated") {
      try { agentRuns.recordStartupProgress(event); } catch { /* Startup telemetry is supplementary. */ }
      return;
    }
    if (event.type !== "queue.updated" || event.data.kind !== "chat" || !event.data.runId) return;
    try { agentRuns.recordModelRequest(event); }
    catch { /* Correlation is supplementary; it must never interrupt inference or later lifecycle subscribers. */ }
  });
  const mediaJobs = new MediaJobCoordinator({ store, artifacts, scheduler, routes, executionIntents, ...(security ? { security } : {}) });
  const mediaPromptProposals = new MediaPromptProposalService({
    scheduler,
    routeId: "fast",
    resolveFastRoute: (ownerUserId) => userRoutes.resolve("fast", ownerUserId ?? LOCAL_OWNER_ID, true),
  });
  const mediaImageTimeoutMs = options.mediaImageTimeoutMs ?? 120_000;
  const context = options.contextManager ?? new ContextManager(store, undefined, {}, createTranscriptMessageHydrator(store, artifacts));
  const conversationTurns = new ConversationTurnService(store, context);
  const piPackages = options.piPackages;
  const modelCatalog = options.modelCatalog;
  const ninferRuntime = options.ninferRuntime;
  const safety = options.safety;
  const unsubscribePersistence = events.subscribe((event) => {
    store.appendLifecycleEvent(event);
    if (event.type === "queue.updated" && event.data.lane === "gpu") store.recordGpuQueueEvent(event);
    // Media jobs never persist to `inference_requests` — they have their own
    // `media_jobs` records and event stream (§5.5).
    if (event.type === "queue.updated" && event.data.kind === "chat") store.recordQueueEvent(event);
  });
  const unsubscribeMetrics = events.subscribe((event) => metrics.observeLifecycleEvent(event));
  const pinnedDefault = routes.resolve("default").recipe;
  lifecycle.pin(pinnedDefault);
  const scheduleDefaultWarm = (label: string, ownerUserId?: string): void => {
    void executionIntents.declare({
      id: randomUUID(),
      type: residencyPolicy.startup.intentType,
      payload: { routeId: residencyPolicy.startup.routeId },
      source: residencyPolicy.startup.source,
      priority: residencyPolicy.startup.priority,
      ...(ownerUserId ? { ownerUserId } : {}),
    }).then((intent) => {
      if (intent.status === "failed") app.log.error({ error: intent.error }, `${label} failed`);
    }).catch((error) => app.log.warn({ error }, `${label} could not be queued`));
  };
  scheduleDefaultWarm("Default startup warm");
  const reconcileLocalModels = () => {
    const previous = lifecycle.pinnedRecipe();
    reconcileRecipeCatalog();
    const next = routes.resolve("default").recipe;
    if (sameRuntimeRecipe(previous, next)) return;
    lifecycle.pin(next);
    scheduleDefaultWarm("Reconciled Default warm");
  };
  const requestStarts = new WeakMap<object, number>();
  const principals = new WeakMap<object, AuthenticatedPrincipal>();
  const internalWorkContexts = new WeakMap<object, { runId?: string; ownerUserId?: string; ownerDeviceId?: string; sessionId?: string; intentId?: string; reservationId?: string }>();
  const ownerUserId = (request: object): string => principals.get(request)?.user.id ?? LOCAL_OWNER_ID;
  app.addHook("onRequest", async (request, reply) => {
    requestStarts.set(request, performance.now());
    const publicPath = request.url.split("?")[0] ?? "/";
    const internalAgent = publicPath === "/v1/chat/completions" && validBearerToken(request.headers.authorization, options.internalAgentToken);
    const devSupervisor = publicPath === "/__fitz/dev/shutdown" && validBearerToken(request.headers.authorization, options.devSessionToken);
    if (authMode === "required" && publicPath === "/health") {
      const principal = security?.authenticate(request.headers.authorization);
      if (principal) principals.set(request, principal);
    }
    if (authMode === "required" && !devSupervisor && publicPath !== "/health" && publicPath !== "/api/v1/pairing/bootstrap" && !(webUiRoot && (publicPath === "/api/v1/pairing/local-browser" || publicPath === "/api/v1/pairing/web-invite")) && !isWebUiPath(request.method, publicPath)) {
      const principal = security?.authenticate(request.headers.authorization);
      if (!principal && !internalAgent) return reply.code(401).send({ error: "Valid device bearer token required" });
      if (principal) principals.set(request, principal);
    }
    if (internalAgent) internalWorkContexts.set(request, trustedInternalWorkContext(request.headers));
  });
  app.addHook("onResponse", async (request, reply) => {
    const startedAt = requestStarts.get(request);
    if (startedAt !== undefined) metrics.observe("http_request_duration_ms", performance.now() - startedAt);
    metrics.increment("http_requests_total");
    metrics.increment(`http_responses_${reply.statusCode}_total`);
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const path = request.url.split("?")[0] ?? "/";
    if (reply.statusCode < 400 || !path?.startsWith("/api/v1/") || typeof payload !== "string") return payload;
    try {
      const body = JSON.parse(payload) as Record<string, unknown>;
      if (typeof body.error !== "string") return payload;
      reply.header("content-type", "application/json; charset=utf-8");
      return JSON.stringify({ ...body, error: classifyHostError(body.error, reply.statusCode) });
    } catch { return payload; }
  });

  app.get("/health", async (request) => {
    const contract = { status: "ok", protocolVersion: PROTOCOL_VERSION, hostContractVersion: HOST_CONTRACT_VERSION };
    // Unauthenticated health checks only expose protocol compatibility. The
    // detailed engine/resource snapshot is operationally sensitive and is
    // returned only to an authenticated Fitz device.
    if (authMode === "required" && !principals.get(request)) return contract;
    const resourceSnapshot = await resources.snapshot();
    return {
      ...contract,
      engine: lifecycle.snapshot(),
      queueDepth: scheduler.queueDepth,
      resources: { ...resourceSnapshot, policy: resources.policy },
      recovery: { interruptedGpuWork: recoveredGpuWork, interruptedRequests: recoveredInterruptedRequests, interruptedInferenceEvidence: recoveredInferenceEvidence, interruptedAgentRuns: recoveredAgentRuns, interruptedToolApprovals: recoveredToolApprovals, interruptedMediaJobs: recoveredMediaJobs },
    };
  });
  if (options.devSessionToken) {
    app.post("/__fitz/dev/shutdown", async (request, reply) => {
      if (!validBearerToken(request.headers.authorization, options.devSessionToken)) {
        return reply.code(401).send({ error: "Valid dev session credential required" });
      }
      reply.raw.once("finish", () => {
        setImmediate(() => { void app.close().catch((error) => app.log.error({ error }, "Dev supervisor shutdown failed")); });
      });
      return reply.code(202).send({ status: "shutting-down" });
    });
  }
  app.get("/api/v1/me", async (request) => { const principal = principals.get(request); return { data: principal ? { authMode: "required", user: principal.user, device: principal.device, routeIds: principal.routeGrants, quota: principal.quota } : { authMode: "disabled" } }; });
  app.post("/api/v1/inference/warm", async (request, reply) => {
    try {
      const body = requireRecord(request.body);
      const publicRouteId = requirePublicRouteId(body.model);
      if (publicRouteId !== "default") throw new TypeError("Only the local Default route can be warmed");
      const principal = principals.get(request);
      if (principal && !security?.authorizeRoute(principal, publicRouteId)) return reply.code(403).send({ error: "Route access denied" });
      routes.resolve(publicRouteId);
      const intent = await executionIntents.declare({
        id: randomUUID(),
        type: residencyPolicy.startup.intentType,
        payload: { routeId: publicRouteId },
        source: residencyPolicy.startup.source,
        priority: residencyPolicy.startup.priority,
        ...(principal ? { ownerUserId: principal.user.id } : {}),
      });
      return reply.code(202).send({ data: { requestId: intent.requestId ?? intent.id, routeId: publicRouteId, status: "queued", intentId: intent.id } });
    } catch (error) {
      if (error instanceof InferenceAdmissionError) reply.header("retry-after", "2");
      return reply.code(error instanceof RouteNotFoundError ? 404 : error instanceof InferenceAdmissionError ? 429 : 400).send({ error: errorMessage(error) });
    }
  });

  app.post("/api/v1/pairing/bootstrap", async (request, reply) => {
    if (!isDirectLoopbackRequest(request) || !isLoopbackHost(request.headers.host)
      || (request.headers.origin !== undefined && !isSameLoopbackOrigin(request))) {
      return reply.code(403).send({ error: "Initial administration setup is only available directly on the host" });
    }
    if (authMode !== "required" || !security) return reply.code(409).send({ error: "Device authentication is not enabled" });
    if (store.listUsers().length > 0) return reply.code(409).send({ error: "The host has already been initialized" });
    const administrator = security.createUser(`${hostname()} Administrator`, "administrator");
    const issued = security.issueDevice(administrator.id, `${hostname()} Desktop`);
    security.setRouteGrants(administrator.id, [...CHAT_ROUTE_IDS]);
    security.audit("security.bootstrapped", administrator.id, "user", administrator.id);
    return reply.code(201).send({ data: { user: administrator, device: issued.device, token: issued.token } });
  });
  if (webUiRoot && authMode === "required") {
    // A browser on this machine needs its own device credential when the
    // desktop already created the administrator. This endpoint is available
    // only with the web UI enabled and only to the same loopback origin.
    app.post("/api/v1/pairing/local-browser", async (request, reply) => {
      if (!isDirectLoopbackRequest(request) || !isSameLoopbackOrigin(request)) {
        return reply.code(403).send({ error: "Local browser pairing requires the same loopback origin" });
      }
      const administrator = store.listUsers().find((user) => user.role === "administrator" && user.status === "active");
      if (!administrator || !security) return reply.code(409).send({ error: "No active administrator is available for local browser pairing" });
      const issued = security.issueDevice(administrator.id, "Local Web Browser");
      security.audit("device.issued", administrator.id, "device", issued.device.id, { source: "local-browser" });
      return reply.code(201).header("cache-control", "no-store").send({ data: { token: issued.token } });
    });
    app.post("/api/v1/pairing/web-invite", async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      const redeemed = webInvites?.redeem(body.code);
      if (!redeemed) return reply.code(403).header("cache-control", "no-store").send({ error: "Invite is invalid, expired, or already used" });
      return reply.code(201).header("cache-control", "no-store").send({ data: { token: redeemed.token } });
    });
  }

  registerOpenAIRoutes({
    app,
    scheduler,
    userRoutes,
    principals,
    internalWorkContexts,
    ...(security ? { security } : {}),
  });

  app.get("/api/v1/events", async (request) => {
    const query = request.query as { after?: string; limit?: string };
    const after = toNonNegativeInteger(query.after, 0);
    const limit = Math.min(toNonNegativeInteger(query.limit, 500), 1_000);
    return {
      protocolVersion: PROTOCOL_VERSION,
      latestSequence: events.latestSequence(),
      events: store.lifecycleEventsAfter(after, limit),
    };
  });
  const contextTokensForRequest = (agentRequest: AgentRunRequest, routeOwnerUserId?: string): number => contextTokensForAgentRequest(
    store,
    agentRequest,
    routeOwnerUserId ?? LOCAL_OWNER_ID,
    (recipe) => lifecycle.localAgentTopology(recipe),
  );
  registerAgentRoutes({
    app,
    store,
    agentRuns,
    scheduler,
    context,
    artifacts,
    executionIntents,
    principals,
    ...(security ? { security } : {}),
    contextTokensForRequest,
  });

  let hostRestartRecovery: Promise<HostRestartRecoveryResult> = Promise.resolve({ resumed: 0, skipped: 0, failed: 0 });
  if (options.autoResumeHostRestarts) {
    hostRestartRecovery = resumeHostRestartedRuns({
      store,
      agentRuns,
      context,
      ...(security ? { security } : {}),
      contextTokensForRequest,
      onSkip: (run, reason) => app.log.debug({ sourceRunId: run.id, reason }, "Automatic agent recovery skipped"),
      onError: (run, error) => app.log.warn({ sourceRunId: run.id, error }, "Automatic agent recovery failed; manual resume remains available"),
    }).catch((error) => {
      app.log.error({ error }, "Automatic agent recovery could not scan interrupted runs");
      return { resumed: 0, skipped: 0, failed: 1 };
    });
  }

  registerMediaRoutes({
    app,
    store,
    mediaJobs,
    artifacts,
    principals,
    ...(security ? { security } : {}),
    imageTimeoutMs: mediaImageTimeoutMs,
    promptProposals: mediaPromptProposals,
  });

  registerJobRoutes({ app, store, principals });
  registerExecutionIntentRoutes({ app, intents: executionIntents, resolveRoute: resolveIntentRoute, principals, ...(security ? { security } : {}) });

  registerWorkspaceRoutes({
    app,
    store,
    artifacts,
    sessionQuery,
    routes,
    context,
    conversationTurns,
    ...(security ? { security } : {}),
    principals,
    ...(options.sessionWorkspaceRoot ? { sessionWorkspaceRoot: options.sessionWorkspaceRoot } : {}),
    ...(options.legacyStandaloneWorkspaceRoot ? { legacyStandaloneWorkspaceRoot: options.legacyStandaloneWorkspaceRoot } : {}),
  });

  registerConsumerConnectionRoutes({
    app,
    store,
    routes,
    userRoutes,
    mediaProviders,
    principals,
    wellKnownMediaRouteIds: MEDIA_ROUTE_IDS,
    ...(security ? { security } : {}),
  });

  const administratorGuard = adminGuard(options.adminToken, authMode, principals);
  registerModelManagementRoutes({
    app,
    store,
    routes,
    adapters,
    lifecycle,
    scheduler,
    mediaJobs,
    principals,
    administratorGuard,
    configuredEngineRoot,
    mediaImageTimeoutMs,
    scheduleDefaultWarm,
  });

  app.get(
    "/api/v1/management/status",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async (request) => {
      reconcileLocalModels();
      const resourceSnapshot = await resources.snapshot();
      return {
        engine: lifecycle.snapshot(),
        residency: lifecycle.residencySnapshot(),
        queueDepth: scheduler.queueDepth,
        resources: { ...resourceSnapshot, policy: resources.policy },
        routes: routes.listRoutes(true),
        recipes: routes.listRecipes(),
        executionIntents: executionIntents.list(),
        speculativeDrafters: options.listSpeculativeDrafters?.() ?? [],
        engines: store.listEngines(),
        cloudRoutes: userRoutes.configuration(ownerUserId(request)),
        chatDefaults: options.hostingService?.configuration().defaults ?? { route: "default", effort: "normal" },
        agentTopologies: agentTopologyPresentations(userRoutes, lifecycle, ownerUserId(request)),
        isAdministrator: true,
        hostName: hostname(),
        engineRoot: configuredEngineRoot,
        engineFolders: scanEngineFolders(configuredEngineRoot, store.listEngines()),
        ...(ninferRuntime ? { ninferRuntime: await ninferRuntime.status() } : {}),
        recoveredInterruptedRequests,
        recoveredAgentRuns,
        recoveredToolApprovals,
        recoveredMediaJobs,
      };
    },
  );

  app.get("/api/v1/configuration", async (request) => {
    reconcileLocalModels();
    const owner = ownerUserId(request);
    const connections = userRoutes.connections(owner);
    const ownedRecipeIds = new Set(connections.flatMap((connection) => [
      ...connection.models.map((model) => model.recipeId),
      ...connection.mediaModels.map((model) => model.recipeId),
    ]));
    const defaultResolved = routes.resolve("default");
    const principal = principals.get(request);
    const sharedRoutes = routes.listRoutes(true).filter((route) => {
      if (ownedRecipeIds.has(route.recipeId)) return true;
      if (!(MEDIA_ROUTE_IDS as readonly string[]).includes(route.id)) return false;
      return authMode === "disabled" || (principal !== undefined && security?.authorizeRoute(principal, route.id) === true);
    });
    const visibleRecipeIds = new Set([
      defaultResolved.recipe.id,
      ...ownedRecipeIds,
      ...sharedRoutes.map((route) => route.recipeId),
    ]);
    return {
      hostName: hostname(),
      isAdministrator: authMode === "disabled" || principals.get(request)?.user.role === "administrator",
      chatDefaults: options.hostingService?.configuration().defaults ?? { route: "default", effort: "normal" },
      agentTopologies: agentTopologyPresentations(userRoutes, lifecycle, owner),
      routes: [
        ...userRoutes.publicRoutes(owner),
        ...sharedRoutes,
      ],
      recipes: routes.listRecipes().filter((recipe) => visibleRecipeIds.has(recipe.id)),
      cloudRoutes: userRoutes.configuration(owner),
    };
  });

  app.get(
    "/api/v1/management/requests",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async (request) => {
      const query = request.query as { limit?: string };
      const limit = Math.min(toNonNegativeInteger(query.limit, 100), 1_000);
      return { data: store.listInferenceRequests(limit) };
    },
  );

  app.get(
    "/api/v1/management/usage",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async (request, reply) => {
      const query = request.query as { from?: string; to?: string; bucket?: string; ownerUserId?: string; ownerDeviceId?: string };
      const to = query.to ? parseUsageDate(query.to) : new Date();
      if (!to) return reply.code(400).send({ error: "Usage to must be an ISO date" });
      const from = query.from ? parseUsageDate(query.from) : new Date(to.getTime() - 7 * 86_400_000);
      if (!from) return reply.code(400).send({ error: "Usage from must be an ISO date" });
      if (from >= to) return reply.code(400).send({ error: "Usage range must start before it ends" });
      if (to.getTime() - from.getTime() > 366 * 86_400_000) return reply.code(400).send({ error: "Usage range cannot exceed 366 days" });
      if (query.bucket && query.bucket !== "hour" && query.bucket !== "day") return reply.code(400).send({ error: "Usage bucket must be hour or day" });
      const bucket = query.bucket === "hour" ? "hour" : "day";
      return { data: store.usageReport({ from: from.toISOString(), to: to.toISOString(), bucket, ...(query.ownerUserId ? { ownerUserId: query.ownerUserId } : {}), ...(query.ownerDeviceId ? { ownerDeviceId: query.ownerDeviceId } : {}) }) };
    },
  );

  app.get(
    "/api/v1/management/gpu-work",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async (request) => {
      const query = request.query as { limit?: string };
      return { data: store.listGpuWork(Math.min(toNonNegativeInteger(query.limit, 100), 1_000)) };
    },
  );

  app.get(
    "/api/v1/management/metrics",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async () => metrics.snapshot(),
  );

  app.get(
    "/api/v1/management/diagnostics",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async () => {
      const resourceSnapshot = await resources.snapshot();
      return redactSecrets({
        generatedAt: new Date().toISOString(),
        versions: {
          host: "0.0.0",
          protocol: PROTOCOL_VERSION,
          node: process.version,
          platform: process.platform,
          architecture: process.arch,
        },
        engine: lifecycle.snapshot(),
        queueDepth: scheduler.queueDepth,
        resources: { ...resourceSnapshot, policy: resources.policy },
        routes: routes.listRoutes(),
        recipes: routes.listRecipes(),
        recentRequests: store.listInferenceRequests(100),
        recentGpuWork: store.listGpuWork(100),
        recentLifecycleEvents: store.lifecycleEventsAfter(
          Math.max(0, store.latestLifecycleSequence() - 100),
          100,
        ),
        metrics: metrics.snapshot(),
      });
    },
  );

  app.post(
    "/api/v1/management/instances/stop",
    { preHandler: adminGuard(options.adminToken, authMode, principals) },
    async (request, reply) => {
      try {
        const body = request.body === undefined ? {} : requireRecord(request.body);
        const mode = body.mode === undefined || body.mode === "graceful"
          ? "graceful"
          : body.mode === "force" ? "force" : undefined;
        if (!mode) throw new TypeError("mode must be graceful or force");
        const reason = body.reason === undefined ? "management-request" : requireString(body.reason, "reason");
        let localRuntimeReleased = false;
        const releaseLocalRuntime = async () => {
          if (localRuntimeReleased || !options.releaseLocalRuntime) return;
          await options.releaseLocalRuntime(reason);
          localRuntimeReleased = true;
        };
        try {
          if (mode === "force") await scheduler.quiesce(reason, reason === "desktop-quit" && options.releaseLocalRuntime
            ? async () => {
              try { await releaseLocalRuntime(); }
              catch (error) { app.log.warn({ error }, "Early local runtime release failed; retrying after engine stop"); }
            }
            : undefined);
          else await lifecycle.stop(reason, mode);
        } finally {
          if (reason === "desktop-quit") await releaseLocalRuntime();
        }
        return { engine: lifecycle.snapshot() };
      } catch (error) {
        return reply.code(error instanceof TypeError ? 400 : 409).send({ error: errorMessage(error) });
      }
    },
  );

  registerRuntimeAdministrationRoutes({ app, principals, administratorGuard, ...(ninferRuntime ? { ninferRuntime } : {}), ...(security ? { security } : {}) });
  if (options.hostingService) registerHostingRoutes({ app, hosting: options.hostingService, principals, administratorGuard, ...(security ? { security } : {}) });
  registerCatalogRoutes({ app, principals, administratorGuard, reconcileLocalModels, ...(piPackages ? { piPackages } : {}), ...(modelCatalog ? { modelCatalog } : {}), ...(security ? { security } : {}), ...(options.listCustomTools ? { listCustomTools: options.listCustomTools } : {}) });
  registerSecurityAdministrationRoutes({ app, store, principals, administratorGuard, ...(options.hostingService ? { hosting: options.hostingService } : {}), ...(webInvites ? { webInvites } : {}), ...(security ? { security } : {}) });
  registerStorageRoutes({ app, store, artifacts, principals, administratorGuard, ...(storageDurability ? { storageDurability } : {}), ...(security ? { security } : {}) });
  registerSafetyAdministrationRoutes({ app, principals, administratorGuard, ...(safety ? { safety } : {}), ...(security ? { security } : {}) });

  if (webUiRoot) {
    const staticWebUiRoot = webUiRoot;
    // The desktop renderer is a plain browser bundle; serving it from the same
    // origin as the API lets one GUI run in both Electron and a web browser.
    // The not-found handler only fires when no API route matched, so it can
    // never shadow the API surface.
    app.get("/", async (_request, reply) => reply.redirect("/renderer/index.html"));
    app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split("?")[0] ?? "/";
      if ((request.method !== "GET" && request.method !== "HEAD") || !isWebUiAssetPath(pathname)) {
        return reply.code(404).send({ error: "Not found" });
      }
      return serveWebUiAsset(request, reply, staticWebUiRoot);
    });
  }

  app.addHook("onClose", async () => {
    await agentRuns.shutdown();
    await mediaJobs.shutdown();
    await executionIntents.close();
    await lifecycle.cancelPreparations();
    await scheduler.shutdown();
    await options.releaseLocalRuntime?.("host-close");
    unsubscribeAgentModelRequests();
    unsubscribeMetrics();
    unsubscribePersistence();
    store.close();
  });

  return {
    app,
    store,
    artifacts,
    ...(storageDurability ? { storageDurability } : {}),
    hostRestartRecovery,
    routes,
    events,
    lifecycle,
    scheduler,
    agentRuns,
    mediaJobs,
    executionIntents,
    context,
    metrics,
    ...(security ? { security } : {}),
    ...(fakeAdapter ? { fakeAdapter } : {}),
    ...(safety ? { safety } : {}),
    sessionQuery,
  };
}

function agentTopologyPresentations(
  routes: UserRouteResolver,
  lifecycle: LifecycleManager,
  ownerUserId: string,
): Record<string, AgentTopologyPresentation> {
  const result: Record<string, AgentTopologyPresentation> = {};
  for (const route of routes.publicRoutes(ownerUserId)) {
    try {
      const resolved = routes.resolve(route.id, ownerUserId, route.id === "fast");
      if (routes.executionClass(route.id, ownerUserId, route.id === "fast") === "self_hosted") {
        const topology = lifecycle.localAgentTopology(resolved.recipe);
        result[route.id] = {
          orchestratorContextTokens: topology.orchestratorContextTokens,
          workerContextTokens: topology.workerContextTokens,
          workerCounts: effortWorkerCounts(() => topology.workerCount),
        };
        continue;
      }
      result[route.id] = {
        orchestratorContextTokens: Math.min(LOCAL_MAIN_CONTEXT_TOKENS, resolved.recipe.contextTokens),
        workerContextTokens: Math.min(LOCAL_WORKER_CONTEXT_TOKENS, resolved.recipe.contextTokens),
        workerCounts: effortWorkerCounts((effort) => cloudWorkerCount(route.id, effort, hasCloudRouteBinding(routes.store, ownerUserId, "fast"))),
      };
    } catch { /* A transiently invalid route is omitted from the capability display. */ }
  }
  return result;
}

function effortWorkerCounts(resolve: (effort: AgentEffort) => number): Record<AgentEffort, number> {
  return { light: resolve("light"), normal: resolve("normal"), high: resolve("high") };
}

function cloudWorkerCount(routeId: string, effort: AgentEffort, hasFastRoute: boolean): number {
  const budget = CLOUD_SUBAGENT_EFFORT_BUDGETS[effort];
  if (routeId === "fast") return budget.fast.fast;
  if (routeId !== "smart") return 0;
  return budget.smart.smart + (hasFastRoute ? budget.smart.fast : 0);
}

function seedDefaults(store: SqliteStore, recipes: Recipe[], routes: Route[]): void {
  if (store.listRecipes().length === 0) {
    for (const recipe of recipes) store.upsertRecipe(recipe);
  }
  if (store.listRoutes().length === 0) {
    for (const route of routes) store.upsertRoute(route);
  }
}

function ensureDefaultRoute(store: SqliteStore, recipes: Recipe[], routes: Route[], supportedAdapterIds: ReadonlySet<string>, allowMissing = false): void {
  const existing = store.listRoutes().find((route) => route.id === "default");
  const existingRecipe = existing ? store.listRecipes().find((recipe) => recipe.id === existing.recipeId) : undefined;
  if (existing && existingRecipe && isLocalTextRecipe(existingRecipe) && supportedAdapterIds.has(existingRecipe.adapter)) {
    if (existing.displayName !== "Local") store.upsertRoute({ ...existing, displayName: "Local" });
    return;
  }
  if (existing) store.deleteRoute(existing.id);
  const route = routes.find((candidate) => candidate.id === "default");
  if (!route) {
    // The engine mode seeds no Default when none of its models is installed
    // (NInfer without payloads). Fall back to a registered local text recipe,
    // such as a vLLM, llama.cpp or crit registration, before giving up.
    const fallback = store.listRecipes().find((recipe) => isLocalTextRecipe(recipe) && supportedAdapterIds.has(recipe.adapter));
    if (fallback) {
      store.upsertRoute({ id: "default", displayName: "Local", description: "Primary route", recipeId: fallback.id, enabled: true, isDefault: true });
      return;
    }
    if (allowMissing) return;
    throw new Error("No local text model is installed for the Default route: install a model of the engine mode or register one under the inference registry's models/");
  }
  const recipe = recipes.find((candidate) => candidate.id === route.recipeId);
  if (!recipe) throw new Error(`Default route recipe is unavailable: ${route.recipeId}`);
  if (!isLocalTextRecipe(recipe)) throw new Error(`Default route recipe must use a local text engine: ${recipe.id}`);
  if (!store.listRecipes().some((candidate) => candidate.id === recipe.id)) store.upsertRecipe(recipe);
  store.upsertRoute(route);
}

function isLocalTextRecipe(recipe: Recipe): boolean {
  return recipe.capabilities.chatCompletions
    && (recipe.capabilities.modalities?.output.length ?? 0) === 0
    && recipe.adapter !== "openai-compatible";
}

function requirePublicRouteId(value: unknown): "default" | "fast" | "smart" {
  if (value === undefined) return "default";
  if (value !== "default" && value !== "fast" && value !== "smart") throw new TypeError("routeId must be default, fast, or smart");
  return value;
}

/** Host-boot follow-up to the restart risk (§5.3/§5.7): interrupted media jobs
 *  with a persisted providerJobId and a provider-template adapter get a
 *  provider-side cancel so an orphaned fal/Replicate job stops billing.
 *  Fire-and-forget and best-effort — never blocks boot or fails recovery. */
function cancelOrphanedProviderJobs(store: SqliteStore, routes: RouteResolver, adapters: EngineAdapterRegistry): void {
  for (const job of store.listMediaJobs({ status: "interrupted" })) {
    const providerJobId = job.providerJobId;
    if (!providerJobId) continue;
    void (async () => {
      try {
        const route = routes.listRoutes(true).find((entry) => entry.id === job.routeId);
        if (!route?.recipeId) return;
        const recipe = routes.listRecipes().find((entry) => entry.id === route.recipeId);
        if (!recipe) return;
        const adapter = adapters.get(recipe.adapter);
        if (!(adapter instanceof MediaProviderEngineAdapter)) return;
        const spec = await adapter.buildLaunchSpec(recipe, { host: "127.0.0.1", port: 0 });
        const handle = await adapter.start(recipe, spec, new AbortController().signal);
        await adapter.cancel(handle, { id: providerJobId, modality: job.modality });
      } catch {
        // Best-effort: the job stays `interrupted` and the residual cost risk
        // is documented; recovery itself already completed above.
      }
    })();
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameRuntimeRecipe(left: Recipe | undefined, right: Recipe): boolean {
  return left !== undefined
    && left.id === right.id
    && left.adapter === right.adapter
    && left.modelId === right.modelId
    && left.contextTokens === right.contextTokens
    && isDeepStrictEqual(left.configuration, right.configuration);
}

/** One-way compatibility migration. Agent allocation is runtime policy, so a
 * legacy recipe topology must never survive long enough to affect resolution
 * or be written back by an unrelated recipe edit. */
function discardLegacyRecipeAgentTopologies(store: SqliteStore): void {
  for (const recipe of store.listRecipes()) {
    const persisted = recipe as Recipe & { agentTopology?: unknown };
    if (!("agentTopology" in persisted)) continue;
    const { agentTopology: _legacy, ...current } = persisted;
    store.upsertRecipe(current);
  }
}

function parseUsageDate(value: string): Date | undefined {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function validBearerToken(authorization: string | undefined, expected: string | undefined): boolean {
  if (!authorization?.startsWith("Bearer ") || !expected) return false;
  const actualHash = createHash("sha256").update(authorization.slice(7)).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function trustedInternalWorkContext(headers: Record<string, string | string[] | undefined>): { runId?: string; ownerUserId?: string; ownerDeviceId?: string; sessionId?: string; intentId?: string; reservationId?: string } {
  const value = (name: string): string | undefined => {
    const candidate = headers[name];
    return typeof candidate === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(candidate) ? candidate : undefined;
  };
  const runId = value("x-fitz-run-id");
  const ownerUserId = value("x-fitz-owner-user-id");
  const ownerDeviceId = value("x-fitz-owner-device-id");
  const sessionId = value("x-fitz-session-id");
  const intentId = value("x-fitz-intent-id");
  const reservationId = value("x-fitz-intent-reservation-id");
  return { ...(runId ? { runId } : {}), ...(ownerUserId ? { ownerUserId } : {}), ...(ownerDeviceId ? { ownerDeviceId } : {}), ...(sessionId ? { sessionId } : {}), ...(intentId ? { intentId } : {}), ...(reservationId ? { reservationId } : {}) };
}

function adminGuard(expectedToken: string | undefined, authMode: "disabled" | "required", principals: WeakMap<object, AuthenticatedPrincipal>) {
  return async (request: { headers: Record<string, string | string[] | undefined> }, reply: any) => {
    if (authMode === "required") {
      if (principals.get(request)?.user.role !== "administrator") return reply.code(403).send({ error: "Administrator authorization required" });
      return;
    }
    if (!expectedToken) return;
    if (request.headers["x-fitz-admin-token"] !== expectedToken) {
      return reply.code(403).send({ error: "Administrator authorization required" });
    }
  };
}

function securityRequired(value: SecurityService | undefined): SecurityService { if (!value) throw new SecurityPolicyError("Authentication is disabled"); return value; }
function requireRecord(value: unknown): Record<string, unknown> { if (!isRecord(value)) throw new TypeError("Body must be an object"); return value; }
function requireString(value: unknown, name: string): string { if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} must be a non-empty string`); return value.trim(); }

function toNonNegativeInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function canAccessOwner(principal: AuthenticatedPrincipal | undefined, ownerUserId: string | undefined): boolean { return !principal || principal.user.role === "administrator" || principal.user.id === ownerUserId; }
function isDirectLoopbackRequest(request: FastifyRequest): boolean {
  const address = request.ip.startsWith("::ffff:") ? request.ip.slice("::ffff:".length) : request.ip;
  if (address !== "127.0.0.1" && address !== "::1") return false;
  const proxyHeaders = [
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "cf-connecting-ip",
    "cf-ray",
    "cf-visitor",
    "tailscale-user-login",
    "tailscale-user-name",
    "tailscale-user-profile-pic",
  ];
  return proxyHeaders.every((name) => request.headers[name] === undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const WEB_UI_ASSETS = new Set([
  "/renderer/index.html",
  "/renderer/styles.css",
  "/renderer/web-bridge.js",
  "/renderer.js",
]);

function isWebUiAssetPath(pathname: string): boolean {
  return WEB_UI_ASSETS.has(pathname) || (pathname.startsWith("/ui/") && pathname.endsWith(".css"));
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(`http://${host}`).hostname.toLowerCase()); }
  catch { return false; }
}

function isSameLoopbackOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (typeof origin !== "string" || typeof request.headers.host !== "string") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:"
      && isLoopbackHost(parsed.host)
      && parsed.host === request.headers.host
      && parsed.pathname === "/"
      && !parsed.search && !parsed.hash;
  } catch { return false; }
}

const WEB_UI_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

/** Serves the small allowlist of browser assets from the built renderer. */
function serveWebUiAsset(request: FastifyRequest, reply: FastifyReply, root: string): void {
  let pathname: string;
  try {
    pathname = decodeURIComponent(request.url.split("?")[0] ?? "/");
  } catch {
    reply.code(400).send({ error: "Bad request" });
    return;
  }
  if (!isWebUiAssetPath(pathname)) {
    reply.code(404).send({ error: "Not found" });
    return;
  }
  const candidate = normalize(join(root, pathname));
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    reply.code(403).send({ error: "Forbidden" });
    return;
  }
  const isFile = existsSync(candidate) && statSync(candidate).isFile();
  if (!isFile) {
    reply.code(404).send({ error: "Web UI asset not found. Build the desktop app first (pnpm --filter @fitz/desktop build)." });
    return;
  }
  reply.header("content-type", WEB_UI_CONTENT_TYPES[extname(candidate).toLowerCase()] ?? "application/octet-stream");
  reply.header("x-content-type-options", "nosniff");
  reply.header("cache-control", "no-cache");
  reply.send(createReadStream(candidate));
}
