import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import type { ManagedLinuxRuntimeTarget } from "@fitz/adapter-openai-compatible";
import type { RouteResolver } from "@fitz/inference-core";
import { detectChatTemplateReasoningControls, type Recipe } from "@fitz/protocol";
import type { SqliteStore } from "@fitz/storage";
import type { FitzRuntimePaths } from "./runtime-paths.js";
import { MANAGED_LINUX_DISTRIBUTION, MANAGED_LINUX_GUEST_ROOT, MANAGED_LINUX_RUNTIME_ID } from "./managed-linux-runtime.js";
import { readRuntimeChatTemplate, type RuntimeChatTemplateTarget } from "./runtime-chat-template.js";

export const FREETOKEN_PLAYBOOK_ID = "freetoken";
const REGISTRATION_DIRECTORY = "freetoken";
const RESERVED_RUNTIME_IDS = new Set(["inference-linux"]);

interface FreeTokenRegistration {
  schemaVersion: 1;
  id: string;
  engine: "freetoken";
  format: "ftw-nvfp4";
  runtime: {
    id: string;
    distribution: string;
    user: string;
    home: string;
  };
  installation: {
    root: string;
    executable: string;
    cudaHome: string;
  };
  source: { repoId: string; revision: string };
  payload: { backend: "runtime-filesystem"; runtimeId: string; path: string };
  recipe: {
    id: string;
    displayName: string;
    modelId: string;
    contextTokens: number;
    serving: {
      maxRunningRequests: number;
      moeStrategy: "auto" | "offload" | "cpu" | "hybrid";
      moeCpuLayers: "auto";
      moeCache: "auto";
      expertLoad: "auto" | "serial" | "parallel";
      kvReserveTokens: number;
      /** Optional measured host pin budget in GiB; omitted keeps FreeToken's default. */
      pinBudgetGb?: number;
    };
    toolCallParser?: string;
    reasoningParser?: string;
  };
  files: number;
  bytes: number;
  sha256: string;
}

export interface FreeTokenReconcileResult {
  registered: string[];
  unregistered: string[];
}

type RuntimePathExists = (target: ManagedLinuxRuntimeTarget, path: string, kind: "directory" | "executable") => boolean;
type ChatTemplateReader = (target: RuntimeChatTemplateTarget, modelPath: string) => string | undefined;

/** Discovers the explicitly registered WSL runtimes before adapters are built.
 * Conflicting runtime declarations are ignored rather than choosing one based
 * on directory iteration order. */
export function discoverFreeTokenRuntimeTargets(paths: FitzRuntimePaths): ReadonlyMap<string, ManagedLinuxRuntimeTarget> {
  const registrations = readRegistrations(registrationRoot(paths));
  const targets = new Map<string, ManagedLinuxRuntimeTarget>();
  const conflicts = new Set<string>();
  for (const registration of registrations.values()) {
    const { id, distribution, user } = registration.runtime;
    if (RESERVED_RUNTIME_IDS.has(id) || conflicts.has(id)) continue;
    const existing = targets.get(id);
    if (existing && (existing.distribution !== distribution || existing.user !== user)) {
      targets.delete(id);
      conflicts.add(id);
      continue;
    }
    targets.set(id, { distribution, user });
  }
  return targets;
}

/** Materializes validated FreeToken FTW registrations as managed recipes. The
 * payload may remain in a named external WSL distribution; only the small
 * registration record lives in Fitz's canonical registry. Hardware-specific
 * cache sizing stays with FreeToken's auto allocator instead of Fitz; WSL
 * registrations may also delegate over-budget layers to CPU decode. */
export class FreeTokenModelReconciler {
  readonly #store: SqliteStore;
  readonly #registrationRoot: string;
  readonly #runtimes: ReadonlyMap<string, ManagedLinuxRuntimeTarget>;
  readonly #runtimePathExists: RuntimePathExists;
  readonly #chatTemplateReader: ChatTemplateReader;

  constructor(
    store: SqliteStore,
    paths: FitzRuntimePaths,
    runtimes: ReadonlyMap<string, ManagedLinuxRuntimeTarget>,
    options: { runtimePathExists?: RuntimePathExists; chatTemplateReader?: ChatTemplateReader } = {},
  ) {
    this.#store = store;
    this.#registrationRoot = registrationRoot(paths);
    this.#runtimes = runtimes;
    this.#runtimePathExists = options.runtimePathExists ?? runtimePathExists;
    this.#chatTemplateReader = options.chatTemplateReader ?? readRuntimeChatTemplate;
  }

  reconcile(routes?: RouteResolver): FreeTokenReconcileResult {
    const registrations = readRegistrations(this.#registrationRoot);
    const runnable = new Map<string, FreeTokenRegistration>();
    for (const registration of registrations.values()) {
      const target = this.#runtimes.get(registration.runtime.id);
      if (!target || target.distribution !== registration.runtime.distribution || (target.user ?? "root") !== registration.runtime.user) continue;
      if (!this.#runtimePathExists(target, registration.installation.executable, "executable")) continue;
      if (!this.#runtimePathExists(target, registration.payload.path, "directory")) continue;
      runnable.set(registration.recipe.id, registration);
    }

    const existingRecipes = new Map(this.#store.listRecipes().map((recipe) => [recipe.id, recipe]));
    const registered: string[] = [];
    const unregistered: string[] = [];
    for (const recipe of existingRecipes.values()) {
      if (recipe.playbookId !== FREETOKEN_PLAYBOOK_ID || runnable.has(recipe.id)) continue;
      this.#dematerialize(recipe.id, routes);
      existingRecipes.delete(recipe.id);
      unregistered.push(recipe.id);
    }

    if (runnable.size === 0) {
      if (this.#store.getEngine(FREETOKEN_PLAYBOOK_ID)) this.#store.deleteEngine(FREETOKEN_PLAYBOOK_ID);
      return { registered, unregistered };
    }

    const first = runnable.values().next().value as FreeTokenRegistration;
    this.#upsertEngine(first);
    for (const registration of runnable.values()) {
      const existing = existingRecipes.get(registration.recipe.id);
      const recipe = this.#recipe(registration, existing);
      this.#store.upsertRecipe(recipe);
      routes?.upsertRecipe(recipe);
      if (!existing) registered.push(recipe.id);
    }
    return { registered, unregistered };
  }

  #recipe(registration: FreeTokenRegistration, existing?: Recipe): Recipe {
    const declared = registration.recipe;
    const serving = declared.serving;
    const target = this.#runtimes.get(registration.runtime.id)!;
    const chatTemplateReasoning = detectChatTemplateReasoningControls(
      this.#chatTemplateReader(target, registration.payload.path),
    );
    const args = [
      "serve",
      "--model", registration.payload.path,
      "--served-model-name", "{model}",
      "--host", "{host}",
      "--port", "{port}",
      "--moe-strategy", serving.moeStrategy,
      "--moe-cpu-layers", serving.moeCpuLayers,
      "--moe-cache-auto",
      "--max-running-requests", String(serving.maxRunningRequests),
      "--expert-load", serving.expertLoad,
      "--max-seq-len-override", "{context}",
      "--kv-reserve-tokens", String(serving.kvReserveTokens),
    ];
    if (declared.reasoningParser) args.push("--reasoning-parser", declared.reasoningParser);
    if (declared.toolCallParser) args.push("--tool-call-parser", declared.toolCallParser);
    return {
      id: declared.id,
      playbookId: FREETOKEN_PLAYBOOK_ID,
      displayName: existing?.displayName ?? declared.displayName,
      adapter: "openai-managed",
      modelId: declared.modelId,
      executionClass: "self_hosted",
      contextTokens: declared.contextTokens,
      capabilities: {
        chatCompletions: true,
        streaming: true,
        toolCalls: Boolean(declared.toolCallParser),
        responseFormat: false,
        minP: true,
        maxConcurrentGenerations: serving.maxRunningRequests,
        ...(chatTemplateReasoning ? { chatTemplateReasoning } : {}),
        modalities: { input: ["text", "image"], output: [] },
      },
      lifecycle: { loadPolicy: "onDemand", evictionPolicy: "never", idleTtlSeconds: 0, minimumResidencySeconds: 0 },
      configuration: {
        enginePath: registration.runtime.id === MANAGED_LINUX_RUNTIME_ID ? posix.join(MANAGED_LINUX_GUEST_ROOT, "engines", FREETOKEN_PLAYBOOK_ID) : registration.installation.root,
        runtime: "linux-managed",
        runtimeId: registration.runtime.id,
        command: registration.installation.executable,
        args,
        workingDirectory: ".",
        healthPath: "/health",
        healthResponse: { status: "ok", maintenance: "serving", model: declared.modelId },
        readinessTimeoutMs: 900_000,
        environment: {
          HOME: registration.runtime.home,
          ...(serving.pinBudgetGb !== undefined ? { FREETOKEN_PIN_BUDGET_GB: String(serving.pinBudgetGb) } : {}),
          CC: "/usr/bin/gcc",
          CXX: "/usr/bin/g++",
          CUDA_HOME: registration.installation.cudaHome,
          PATH: `${registration.installation.root}/bin:${registration.installation.cudaHome}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
        },
      },
    };
  }

  #upsertEngine(registration: FreeTokenRegistration): void {
    const existing = this.#store.getEngine(FREETOKEN_PLAYBOOK_ID);
    const now = new Date().toISOString();
    this.#store.upsertEngine({
      id: FREETOKEN_PLAYBOOK_ID,
      folderName: FREETOKEN_PLAYBOOK_ID,
      displayName: existing?.displayName ?? "FreeToken",
      connectionMode: "managed",
      runtime: "linux-managed",
      runtimeId: registration.runtime.id,
      baseUrl: "http://127.0.0.1",
      healthPath: "/health",
      launchCommand: registration.installation.executable,
      launchArguments: ["serve", "--model", registration.payload.path, "--host", "{host}", "--port", "{port}"],
      workingDirectory: ".",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  #dematerialize(recipeId: string, routes?: RouteResolver): void {
    for (const route of this.#store.listRoutes().filter((candidate) => candidate.recipeId === recipeId)) {
      this.#store.deleteRoute(route.id);
      routes?.deleteRoute(route.id);
    }
    this.#store.deleteRecipe(recipeId);
    routes?.deleteRecipe(recipeId);
  }
}

function registrationRoot(paths: FitzRuntimePaths): string {
  return resolve(join(paths.modelRoot, REGISTRATION_DIRECTORY));
}

function readRegistrations(root: string): Map<string, FreeTokenRegistration> {
  mkdirSync(root, { recursive: true });
  const registrations = new Map<string, FreeTokenRegistration>();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const value = JSON.parse(readFileSync(join(root, entry.name), "utf8")) as unknown;
      if (validRegistration(value)) registrations.set(value.id, value);
    } catch { /* Malformed registrations never authorize runtime execution. */ }
  }
  return registrations;
}

function validRegistration(value: unknown): value is FreeTokenRegistration {
  if (!value || typeof value !== "object") return false;
  const registration = value as Partial<FreeTokenRegistration>;
  const runtime = registration.runtime;
  const installation = registration.installation;
  const payload = registration.payload;
  const recipe = registration.recipe;
  const serving = recipe?.serving;
  return Boolean(
    registration.schemaVersion === 1
    && registration.engine === "freetoken"
    && registration.format === "ftw-nvfp4"
    && safeId(registration.id)
    && runtime && safeId(runtime.id)
    && safeDistribution(runtime.distribution) && safeLinuxUser(runtime.user) && absolutePosix(runtime.home)
    && (
      !RESERVED_RUNTIME_IDS.has(runtime.id)
      || (runtime.id === MANAGED_LINUX_RUNTIME_ID
        && runtime.distribution === MANAGED_LINUX_DISTRIBUTION
        && runtime.user === "root" && runtime.home === "/root"
        && installation && installation.root === posix.join(MANAGED_LINUX_GUEST_ROOT, "engines", FREETOKEN_PLAYBOOK_ID, ".venv")
        && payload && insidePath(`${MANAGED_LINUX_GUEST_ROOT}/models`, payload.path))
    )
    && installation && absolutePosix(installation.root) && absolutePosix(installation.executable)
    && insidePath(installation.root, installation.executable) && absolutePosix(installation.cudaHome)
    && payload?.backend === "runtime-filesystem" && payload.runtimeId === runtime.id && absolutePosix(payload.path)
    && recipe && recipe.id === registration.id && safeId(recipe.id) && nonEmpty(recipe.displayName) && safeId(recipe.modelId)
    && positiveInteger(recipe.contextTokens)
    && serving && positiveInteger(serving.maxRunningRequests) && serving.maxRunningRequests <= 8
    && ["auto", "offload", "cpu", "hybrid"].includes(serving.moeStrategy)
    && serving.moeCpuLayers === "auto" && serving.moeCache === "auto"
    && ["auto", "serial", "parallel"].includes(serving.expertLoad)
    && positiveInteger(serving.kvReserveTokens)
    && (serving.pinBudgetGb === undefined || (typeof serving.pinBudgetGb === "number" && Number.isFinite(serving.pinBudgetGb) && serving.pinBudgetGb > 0))
    && optionalSafeArgument(recipe.toolCallParser) && optionalSafeArgument(recipe.reasoningParser)
    && nonEmpty(registration.source?.repoId) && nonEmpty(registration.source?.revision)
    && positiveInteger(registration.files) && positiveInteger(registration.bytes)
    && typeof registration.sha256 === "string" && /^[a-f0-9]{64}$/i.test(registration.sha256)
  );
}

function safeId(value: unknown): value is string { return typeof value === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(value); }
function safeDistribution(value: unknown): value is string { return typeof value === "string" && /^[a-z0-9][a-z0-9._ -]*$/i.test(value); }
function safeLinuxUser(value: unknown): value is string { return typeof value === "string" && /^[a-z_][a-z0-9_-]*$/i.test(value); }
function nonEmpty(value: unknown): value is string { return typeof value === "string" && Boolean(value.trim()); }
function positiveInteger(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function absolutePosix(value: unknown): value is string { return typeof value === "string" && posix.isAbsolute(value); }
function optionalSafeArgument(value: unknown): boolean { return value === undefined || (typeof value === "string" && /^[a-z0-9_-]+$/i.test(value)); }
function insidePath(parent: string, child: string): boolean {
  const relative = posix.relative(posix.resolve(parent), posix.resolve(child));
  return relative !== "" && !relative.startsWith("..") && !posix.isAbsolute(relative);
}

function runtimePathExists(target: ManagedLinuxRuntimeTarget, path: string, kind: "directory" | "executable"): boolean {
  if (process.platform !== "win32") return false;
  const flag = kind === "directory" ? "-d" : "-x";
  const result = spawnSync("wsl.exe", ["-d", target.distribution, "-u", "root", "--", "test", flag, path], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 15_000,
  });
  return result.status === 0;
}
