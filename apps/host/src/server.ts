import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NInferEngineAdapter } from "@fitz/adapter-ninfer";
import { FakeEngineAdapter } from "@fitz/inference-core/testing";
import { managedProcessOwnerId } from "@fitz/inference-core";
import { FakeMediaEngineAdapter } from "./testing/fake-media-adapter.js";
import { ManagedOpenAIEngineAdapter, OpenAICompatibleEngineAdapter } from "@fitz/adapter-openai-compatible";
import { ComfyUIEngineAdapter } from "@fitz/adapter-comfyui";
import { applyPendingStorageRestore, ArtifactRepository, LocalBlobStore, SqliteSessionQueryService, SqliteStore, StorageDurabilityService } from "@fitz/storage";
import { SecurityService } from "@fitz/security";
import { createHost } from "./create-app.js";
import type { MediaJobCoordinator } from "./media-jobs.js";
import { ModelCatalogService } from "./model-catalog.js";
import { PiAgentRuntime, PiPackageService, WorkspaceMutationLeaseManager } from "@fitz/agent-pi";
import { createNInferPlaybook } from "./ninfer-playbook.js";
import { createComfyUIPlaybook } from "./comfyui-playbook.js";
import { NInferModelCatalog, reconcileNInferConfiguration } from "./ninfer-reconcile.js";
import { createToolApprovalRequester } from "./tool-approval-gate.js";
import { contextTokensForAgentRequest, contextTokensForRoute, reasoningControlsForAgentRequest, strictToolSchemasForAgentRequest } from "./route-context.js";
import { WindowsStartupManager } from "@fitz/connectivity";
import { SharedHostGateway, TailscaleFunnelManager } from "@fitz/connectivity";
import { FitzConfigService } from "@fitz/config";
import { assertExternalInferenceRegistry, migrateLegacyDataRoot, resolveRuntimePaths } from "./runtime-paths.js";
import { NInferRuntimeManager } from "./ninfer-runtime.js";
import { NINFER_MODEL_PROFILES, ninferProfileDiscoveryFileNames } from "./ninfer-model-profiles.js";
import { managedLinuxRuntimeLayout, managedLinuxRuntimeMap, terminateManagedLinuxRuntime } from "./managed-linux-runtime.js";
import { AgentSafetyService } from "./agent-safety/index.js";
import { localComfyUIPaths, localComfyUIRecipeIds, localH3ReferenceModelInstalled, reconcileLocalComfyUIConfiguration } from "./comfyui-reconcile.js";
import { ensureComfyUISafeModeExtension } from "./comfyui-safe-mode.js";
import { DEFAULT_RECIPES, DEFAULT_ROUTES } from "./defaults.js";
import { HostInstanceLock } from "./host-instance-lock.js";
import { installGracefulShutdown } from "./graceful-shutdown.js";
import { LlamaCppModelReconciler } from "./llama-cpp-reconcile.js";
import { VllmModelReconciler } from "./vllm-reconcile.js";
import { CritModelReconciler } from "./crit-reconcile.js";
import { discoverFreeTokenRuntimeTargets, FreeTokenModelReconciler } from "./freetoken-reconcile.js";
import { subagentRouteBudget } from "./subagent-tools.js";
import type { AgentRunCoordinator } from "./agent-runs.js";
import { LOCAL_OWNER_ID } from "./user-route-resolver.js";
import { HostingService } from "./hosting-service.js";
import { createAgentRunPlanPolicy } from "./agent-plan-tools.js";
import { buildCustomToolDefinitions, listCustomToolSummaries } from "./custom-tools.js";
import { ToolResultSpillStore } from "./tool-result-spill-store.js";
import type { Recipe, ResolvedAgentTopology } from "@fitz/protocol";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const webUiRoot = process.env.FITZ_WEB_UI_ROOT ? resolve(process.env.FITZ_WEB_UI_ROOT) : undefined;
if (webUiRoot && !existsSync(join(webUiRoot, "renderer", "index.html"))) {
  throw new Error(`Built web UI not found at ${webUiRoot}; run the desktop build first`);
}
migrateLegacyDataRoot();
const runtimePaths = resolveRuntimePaths();
const processOwnerId = managedProcessOwnerId(runtimePaths.dataRoot);
assertExternalInferenceRegistry(runtimePaths.llmRoot, resolve(moduleDirectory, "../../.."));
const bundledNpmCli = resolve(moduleDirectory, "../node_modules/npm/bin/npm-cli.js");
const npmCliPath = process.env.FITZ_NPM_CLI_PATH ?? (existsSync(bundledNpmCli) ? bundledNpmCli : undefined);
const databasePath = runtimePaths.databasePath;
const host = process.env.FITZ_HOST ?? "127.0.0.1";
const port = parsePort(process.env.FITZ_PORT ?? "8787");
const engineMode = process.env.FITZ_ENGINE_MODE ?? "ninfer";
const authMode = process.env.FITZ_AUTH_MODE === "disabled" ? "disabled" : "required";
const agentRuntimeMode = process.env.FITZ_AGENT_RUNTIME ?? "pi";
const agentBaseUrl = process.env.FITZ_AGENT_BASE_URL ?? `http://127.0.0.1:${port}/v1`;
const internalAgentToken = agentRuntimeMode === "pi" && !process.env.FITZ_AGENT_BASE_URL ? randomBytes(32).toString("base64url") : undefined;

mkdirSync(runtimePaths.dataRoot, { recursive: true });
const chatWorkspacesDir = join(runtimePaths.dataRoot, "chat-workspaces");
const sessionWorkspaceRoot = (sessionId: string): string => {
  const root = join(chatWorkspacesDir, sessionId);
  mkdirSync(root, { recursive: true });
  return root;
};
const hostInstanceLock = HostInstanceLock.acquire(join(runtimePaths.dataRoot, "host.lock"));
const restoredStorage = await applyPendingStorageRestore(runtimePaths);
if (restoredStorage) console.info("Scheduled storage restore applied", restoredStorage);
mkdirSync(dirname(databasePath), { recursive: true });
for (const directory of [runtimePaths.piAgentDir, runtimePaths.logsDir, runtimePaths.cacheDir, runtimePaths.engineRoot, runtimePaths.modelRoot, runtimePaths.ggufModelRoot, runtimePaths.runtimeRoot, runtimePaths.snapshotsDir, runtimePaths.artifactsDir, runtimePaths.backupsDir, chatWorkspacesDir]) mkdirSync(directory, { recursive: true });
ensureComfyUISafeModeExtension(localComfyUIPaths(runtimePaths).hostBaseDir);
const linuxRuntimeLayout = managedLinuxRuntimeLayout(runtimePaths);
const linuxRuntimes = new Map([
  ...managedLinuxRuntimeMap(linuxRuntimeLayout),
  ...discoverFreeTokenRuntimeTargets(runtimePaths),
]);
const ninferRuntime = engineMode === "ninfer" && process.platform === "win32"
  ? new NInferRuntimeManager({ paths: runtimePaths })
  : undefined;
const initialNInferModelFiles = ninferRuntime ? installedNInferModelFiles() : undefined;
const engineOptions = engineModeOptions(engineMode);
const store = new SqliteStore(databasePath);
const toolResultSpills = new ToolResultSpillStore((sessionId) => store.getSession(sessionId)?.workspaceRoot ?? sessionWorkspaceRoot(sessionId));
// Project chats historically relied entirely on their project root. Attach a
// chat-owned output directory during migration; old standalone chats retain
// their original host CWD so existing relative file links keep working.
for (const project of store.listProjects()) {
  for (const session of store.listSessions(project.id)) {
    if (!session.workspaceRoot) store.updateSession({ ...session, workspaceRoot: sessionWorkspaceRoot(session.id) });
  }
}
const configuration = new FitzConfigService({
  path: join(runtimePaths.dataRoot, "fitz.config.json"),
  defaults: {
    inference: {
      reserveVramMiB: parseNonNegativeInteger(process.env.FITZ_RESERVE_VRAM_MIB ?? "800", "FITZ_RESERVE_VRAM_MIB"),
      agentConcurrency: parsePositiveInteger(process.env.FITZ_AGENT_CONCURRENCY ?? "4", "FITZ_AGENT_CONCURRENCY"),
      agentConcurrencyPerUser: parsePositiveInteger(process.env.FITZ_AGENT_CONCURRENCY_PER_USER ?? "1", "FITZ_AGENT_CONCURRENCY_PER_USER"),
    },
  },
});
const legacySettings = store.listLegacySettings();
configuration.migrateLegacySettings(Object.fromEntries(Object.entries(legacySettings).filter(([key]) => key !== "consumerConnections" && key !== "consumerCloudRoutes")));
// Remove duplicates written by development builds that briefly treated
// provider connection records as settings. SQLite remains authoritative.
configuration.delete("consumerConnections");
configuration.delete("consumerCloudRoutes");
store.useSettingsBackend(configuration);
const desiredConfiguration = configuration.read();
const reserveVramMiB = desiredConfiguration.inference.reserveVramMiB;
const agentConcurrency = desiredConfiguration.inference.agentConcurrency;
const agentConcurrencyPerOwner = desiredConfiguration.inference.agentConcurrencyPerUser;
const startupManager = new WindowsStartupManager(process.env.FITZ_STARTUP_LAUNCHER ?? resolve(moduleDirectory, "../start-host.ps1"));
const sharingGateway = new SharedHostGateway({ target: new URL(`http://127.0.0.1:${port}`), port: desiredConfiguration.hosting.gatewayPort, webUiEnabled: Boolean(webUiRoot) });
const funnelManager = new TailscaleFunnelManager({ target: new URL(sharingGateway.origin), httpsPort: desiredConfiguration.hosting.publicPort });
const hosting = new HostingService({ config: configuration, gateway: sharingGateway, funnel: funnelManager, startup: startupManager, onError: (error) => console.warn("Hosting reconciliation failed", error) });
const llamaCppModels = new LlamaCppModelReconciler(store, runtimePaths);
const vllmModels = new VllmModelReconciler(store, runtimePaths, linuxRuntimeLayout);
const critModels = new CritModelReconciler(store, runtimePaths, linuxRuntimeLayout);
const freeTokenModels = new FreeTokenModelReconciler(store, runtimePaths, linuxRuntimes);
const artifacts = new ArtifactRepository(store, new LocalBlobStore(runtimePaths.artifactsDir), { quotaBytes: () => store.getSetting<number>("artifactStorageQuotaBytes") });
const artifactRecovery = await artifacts.initialize();
if (artifactRecovery.migrated || artifactRecovery.collected) console.info("Artifact store reconciled", artifactRecovery);
const sessionQuery = new SqliteSessionQueryService(store, { artifacts });
const storageDurability = new StorageDurabilityService(artifacts, runtimePaths);
const storeInitiallyEmpty = store.listRecipes().length === 0;
const authPepper = authMode === "required" ? resolveAuthPepper(store) : undefined;
// One SecurityService shared by HTTP auth, the media coordinator, and the agent media
// tools: in-process submits build device-less principals via `principalForUser` (§5.9).
const security = authPepper ? new SecurityService(store, authPepper) : undefined;
if (engineMode === "ninfer") {
  if (!ninferRuntime) throw new Error("NInfer requires the canonical inference-linux runtime");
  reconcileNInferConfiguration(store, ninferRuntime.layout, initialNInferModelFiles);
}
const ninferModelCatalog = ninferRuntime && initialNInferModelFiles
  ? new NInferModelCatalog(store, ninferRuntime.layout, initialNInferModelFiles)
  : undefined;
// A fresh store is seeded atomically by createHost from engineOptions. Existing
// stores need an additive reconcile because seedDefaults is intentionally
// create-only and must not reset user route assignments.
if (!storeInitiallyEmpty) reconcileLocalComfyUIConfiguration(store, runtimePaths);
enforceModelResidency(store);
// Safety layer: deterministic policy engine (trash-everything deletes, zone blocking),
// per-run workspace snapshots, run trash, and secret redaction. Machine guarantees only.
const safety = new AgentSafetyService({
  store,
  snapshotsDir: runtimePaths.snapshotsDir,
  runtimeDirs: [runtimePaths.piAgentDir, runtimePaths.logsDir, runtimePaths.cacheDir, runtimePaths.engineRoot, runtimePaths.modelRoot, runtimePaths.runtimeRoot, runtimePaths.llmRoot],
});
// Late-bound: the media coordinator is constructed inside createHost, but customTools
// runs per agent run — after host startup — so the closure reads the assigned instance.
let mediaJobs: MediaJobCoordinator | undefined;
let agentRuns: AgentRunCoordinator | undefined;
let loadedLocalTopology: ((recipe: Recipe) => ResolvedAgentTopology) | undefined;
const workspaceMutationLeases = new WorkspaceMutationLeaseManager();
const runtime = createHost({
  store,
  artifacts,
  sessionWorkspaceRoot,
  legacyStandaloneWorkspaceRoot: process.cwd(),
  storageDurability,
  releaseLocalRuntime: () => terminateManagedLinuxRuntime(linuxRuntimeLayout),
  logger: true,
  resourcePolicy: { reserveVramMiB },
  authMode,
  safety,
  agentConcurrency,
  agentConcurrencyPerOwner,
  ...(security ? { security } : {}),
  ...(internalAgentToken ? { internalAgentToken } : {}),
  ...(process.env.FITZ_DEV_SESSION_TOKEN ? { devSessionToken: process.env.FITZ_DEV_SESSION_TOKEN } : {}),
  sessionQuery,
  localPort: port,
  autoResumeHostRestarts: true,
  ...(webUiRoot ? { webUiRoot } : {}),
  hostingService: hosting,
  engineRoot: runtimePaths.engineRoot,
  piPackages: new PiPackageService({
    agentDir: runtimePaths.piAgentDir,
    cwd: process.cwd(),
    ...(npmCliPath ? { npmCommand: [process.execPath, npmCliPath] } : {}),
  }),
  modelCatalog: new ModelCatalogService({
    modelRoot: runtimePaths.ggufModelRoot,
    ...(process.env.FITZ_HF_ENDPOINT ? { endpoint: process.env.FITZ_HF_ENDPOINT } : {}),
  }),
  reconcileLocalModels: (routes) => {
    ninferModelCatalog?.refreshIfNewFiles(routes, installedNInferModelFiles());
    llamaCppModels.reconcile(routes);
    vllmModels.reconcile(routes);
    critModels.reconcile(routes);
    freeTokenModels.reconcile(routes);
  },
  listSpeculativeDrafters: () => llamaCppModels.listDrafterCandidates(),
  ...(ninferRuntime ? { ninferRuntime } : {}),
  ...(authPepper ? { authPepper } : {}),
  ...engineOptions,
  ...(process.env.FITZ_ADMIN_TOKEN ? { adminToken: process.env.FITZ_ADMIN_TOKEN } : {}),
  ...(agentRuntimeMode === "pi" ? {
    agentRuntime: new PiAgentRuntime({
      baseUrl: agentBaseUrl,
      apiKey: process.env.FITZ_AGENT_API_KEY ?? internalAgentToken ?? "fitz-local",
      thinkingLevel: (request) => request.effort === "high" ? "high" : request.effort === "light" ? "low" : "medium",
      reasoningControls: (request, context) => reasoningControlsForAgentRequest(store, request, context?.ownerUserId),
      supportsStrictMode: (request, context) => strictToolSchemasForAgentRequest(store, request, context?.ownerUserId),
      forwardWorkContext: Boolean(internalAgentToken),
      // The pi session's context window must match the recipe the route resolves to
      // (e.g. 131072 for consumer/DeepSeek routes, 100000 for ninfer), not a fixed default.
      contextWindow: (request, context) => contextTokensForAgentRequest(store, request, context?.ownerUserId, loadedLocalTopology),
      cwd: (request) => {
        if (process.env.FITZ_AGENT_CWD) return process.env.FITZ_AGENT_CWD;
        const inheritedSessionId = request.delegation
          ? store.getAgentRun(request.delegation.parentRunId)?.sessionId
          : undefined;
        const sessionId = request.sessionId ?? inheritedSessionId;
        const session = sessionId ? store.getSession(sessionId) : undefined;
        const project = session?.projectId ? store.getProject(session.projectId) : undefined;
        return project?.rootPath ?? session?.workspaceRoot ?? process.cwd();
      },
      requestToolApproval: createToolApprovalRequester(store),
      toolPolicy: safety.createToolEvaluator(),
      toolLease: workspaceMutationLeases.acquire,
      redactToolResult: safety.createResultRedactor(),
      spillToolResult: (request) => toolResultSpills.write(request),
      subagentBudget: (request, context) => subagentRouteBudget(store, context?.ownerUserId ?? LOCAL_OWNER_ID, request.model, request.effort ?? "normal", loadedLocalTopology),
      runPlan: (_request, context) => context?.runId ? createAgentRunPlanPolicy(store, context.runId) : undefined,
      customTools: (context) => buildCustomToolDefinitions({
        store,
        safety,
        ...(security ? { security } : {}),
        // Late-bound members are assigned after createHost() returns; reading them
        // on each invocation keeps the tool set current for every run.
        ...(mediaJobs ? { mediaJobs } : {}),
        ...(agentRuns ? { agentRuns } : {}),
        ...(loadedLocalTopology ? { loadedLocalTopology } : {}),
      }, context),
      agentDir: runtimePaths.piAgentDir,
      llmRoot: runtimePaths.llmRoot,
    }),
  } : {}),
  // The Plugins page's Built-in tab lists Fitz-owned runtime tools.
  // Late-bound members are read per request so the list matches what runs get.
  listCustomTools: () => listCustomToolSummaries({
    store,
    safety,
    ...(security ? { security } : {}),
    ...(mediaJobs ? { mediaJobs } : {}),
    ...(agentRuns ? { agentRuns } : {}),
    ...(loadedLocalTopology ? { loadedLocalTopology } : {}),
  }),
});
loadedLocalTopology = (recipe) => runtime.lifecycle.localAgentTopology(recipe);
mediaJobs = runtime.mediaJobs;
agentRuns = runtime.agentRuns;
let removeSignalHandlers: () => void = () => undefined;
runtime.app.addHook("onClose", async () => {
  removeSignalHandlers();
  await hosting.close();
  await hostInstanceLock.release();
});
// On a fresh database createHost seeds the complete engine-mode recipe set first;
// reconcile afterward so ComfyUI also gets its Playbooks registration without
// suppressing the normal chat defaults. Pacing is engine-side (the extension
// under data/comfyui), so no host-owned performance mode is set here.
if (storeInitiallyEmpty) reconcileLocalComfyUIConfiguration(store, runtimePaths);
if (storeInitiallyEmpty) enforceModelResidency(store);

await runtime.app.listen({ host, port });
try { await hosting.initialize(); }
catch (error) { runtime.app.log.error({ error }, "Fitz Hosting could not initialize"); }
removeSignalHandlers = installGracefulShutdown(
  () => runtime.app.close(),
  { onError: (error) => runtime.app.log.error({ error }, "Graceful shutdown failed") },
);

function parsePort(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`Invalid FITZ_PORT: ${value}`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`Invalid ${name}: ${value}`);
  return parsed;
}

function resolveAuthPepper(store: SqliteStore): string {
  const configured = process.env.FITZ_AUTH_PEPPER?.trim();
  if (configured) return configured;
  const stored = store.getSetting<string>("security.authPepper");
  if (stored) return stored;
  const generated = randomBytes(32).toString("base64url");
  store.setSetting("security.authPepper", generated);
  return generated;
}

function ninferOptions() {
  if (!ninferRuntime) throw new Error("NInfer requires the canonical inference-linux runtime");
  const playbook = createNInferPlaybook(ninferRuntime.layout, initialNInferModelFiles);
  const mediaPlaybook = installedLocalComfyUIPlaybook();
  const adapter = new NInferEngineAdapter({ managedLinux: { distribution: ninferRuntime.layout.distribution, user: "root" }, processOwnerId });
  return {
    adapters: [adapter, new ComfyUIEngineAdapter({ linuxRuntimes, processOwnerId }), managedOpenAIAdapter(), new OpenAICompatibleEngineAdapter()],
    initialRecipes: [...playbook.recipes, ...(mediaPlaybook?.recipes ?? [])],
    initialRoutes: [...playbook.routes, ...(mediaPlaybook?.routes ?? [])],
  };
}

function installedNInferModelFiles(): Set<string> {
  return new Set(NINFER_MODEL_PROFILES
    .flatMap((profile) => ninferProfileDiscoveryFileNames(profile)
      .filter((fileName) => existsSync(join(runtimePaths.modelRoot, profile.engineId, fileName)))));
}

function installedLocalComfyUIPlaybook() {
  const local = localComfyUIPaths(runtimePaths);
  const recipeIds = localComfyUIRecipeIds(runtimePaths, local);
  if (recipeIds.length === 0) return undefined;
  return createComfyUIPlaybook({
    engineDir: local.engineDir,
    executable: local.executable,
    launchArgs: ["--base-directory", local.baseDir, "--extra-model-paths-config", local.modelConfigPath, "--output-directory", local.outputDir],
    runtime: "linux-managed",
    runtimeId: linuxRuntimeLayout.id,
    recipeIds,
    h3ReferenceEnabled: recipeIds.includes("h3-video") && localH3ReferenceModelInstalled(runtimePaths),
  });
}

function enforceModelResidency(store: SqliteStore): void {
  for (const recipe of store.listRecipes()) {
    const isMedia = (recipe.capabilities.modalities?.output.length ?? 0) > 0;
    if (isMedia) {
      store.upsertRecipe({
        ...recipe,
        lifecycle: { ...recipe.lifecycle, evictionPolicy: "immediate", idleTtlSeconds: 0, minimumResidencySeconds: 0 },
      });
      continue;
    }
    if (recipe.adapter === "openai-compatible") continue;
    store.upsertRecipe({
      ...recipe,
      lifecycle: {
        ...recipe.lifecycle,
        evictionPolicy: "never",
        idleTtlSeconds: 0,
        minimumResidencySeconds: 0,
      },
    });
  }
}

function engineModeOptions(mode: string) {
  if (mode === "fake") {
    const fakeAdapter = new FakeEngineAdapter({
      loadDelayMs: parseNonNegativeInteger(process.env.FITZ_FAKE_LOAD_DELAY_MS ?? "0", "FITZ_FAKE_LOAD_DELAY_MS"),
      tokenDelayMs: parseNonNegativeInteger(process.env.FITZ_FAKE_TOKEN_DELAY_MS ?? "0", "FITZ_FAKE_TOKEN_DELAY_MS"),
    });
    const mediaPlaybook = installedLocalComfyUIPlaybook();
    return {
      fakeAdapter,
      adapters: [fakeAdapter, new FakeMediaEngineAdapter(), new ComfyUIEngineAdapter({ linuxRuntimes, processOwnerId }), managedOpenAIAdapter(), new OpenAICompatibleEngineAdapter()],
      initialRecipes: [...DEFAULT_RECIPES, ...(mediaPlaybook?.recipes ?? [])],
      initialRoutes: [...DEFAULT_ROUTES, ...(mediaPlaybook?.routes ?? [])],
    };
  }
  if (mode === "ninfer") return ninferOptions();
  throw new Error(`Unsupported FITZ_ENGINE_MODE: ${mode}`);
}

function managedOpenAIAdapter(): ManagedOpenAIEngineAdapter {
  return new ManagedOpenAIEngineAdapter({ linuxRuntimes, processOwnerId });
}


function parsePositiveInteger(value: string, name: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Invalid ${name}: ${value}`);
  return parsed;
}
