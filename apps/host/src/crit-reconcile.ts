import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import type { RouteResolver } from "@fitz/inference-core";
import { detectChatTemplateReasoningControls, type Recipe } from "@fitz/protocol";
import type { SqliteStore } from "@fitz/storage";
import { withLocalAgentCapacity } from "./local-agent-capacity.js";
import type { ManagedLinuxRuntimeLayout } from "./managed-linux-runtime.js";
import { readRuntimeChatTemplate, type RuntimeChatTemplateTarget } from "./runtime-chat-template.js";
import type { FitzRuntimePaths } from "./runtime-paths.js";

export const CRIT_PLAYBOOK_ID = "crit";

/** One crit-hub engine installed by `crit pull` into a crit engine store, and
 * the checkpoint it serves. crit owns the engine's design, context and
 * kernels; the registration only says where the installation is. */
interface CritModelRegistration {
  schemaVersion: 1;
  id: string;
  engine: "crit";
  /** The crit-hub engine, OWNER/NAME, as `crit serve --engine` takes it. */
  hubEngine: string;
  installation: {
    /** The `crit` executable of the crit release the engine's card requires. */
    executable: string;
    /** The engine store `crit pull --store` installed into. */
    store: string;
    environment?: Record<string, string>;
  };
  source: { repoId: string; revision: string; engineRevision: string };
  payload: { backend: "runtime-filesystem"; runtimeId: string; path: string };
  recipe: {
    id: string;
    displayName: string;
    modelId: string;
    /** The context the engine was installed at (its KV pool). */
    contextTokens: number;
    toolCalls: boolean;
    /** Only for an engine package that declares chat-tools-strict-v1; crit
     * refuses strict tool schemas (400) from any other package. */
    strictToolSchemas?: boolean;
  };
}

export interface CritReconcileResult {
  registered: string[];
  unregistered: string[];
}

type RuntimePathExists = (path: string, kind: "directory" | "executable") => boolean;
type ChatTemplateReader = (target: RuntimeChatTemplateTarget, modelPath: string) => string | undefined;

/** Materializes recipes for crit engines from registrations in `models/crit`.
 * A recipe exists only while the crit executable, the installed engine and
 * the checkpoint all exist in the managed runtime; registrations survive. */
export class CritModelReconciler {
  readonly #store: SqliteStore;
  readonly #layout: ManagedLinuxRuntimeLayout;
  readonly #registrationRoot: string;
  readonly #runtimePathExists: RuntimePathExists;
  readonly #chatTemplateReader: ChatTemplateReader;

  constructor(
    store: SqliteStore,
    paths: FitzRuntimePaths,
    layout: ManagedLinuxRuntimeLayout,
    options: { runtimePathExists?: RuntimePathExists; chatTemplateReader?: ChatTemplateReader } = {},
  ) {
    this.#store = store;
    this.#layout = layout;
    this.#registrationRoot = resolve(join(paths.modelRoot, CRIT_PLAYBOOK_ID));
    this.#runtimePathExists = options.runtimePathExists ?? ((path, kind) => runtimePathExists(layout, path, kind));
    this.#chatTemplateReader = options.chatTemplateReader ?? readRuntimeChatTemplate;
  }

  reconcile(routes?: RouteResolver): CritReconcileResult {
    mkdirSync(this.#registrationRoot, { recursive: true });
    const runnable = new Map<string, CritModelRegistration>();
    for (const registration of this.#readRegistrations().values()) {
      const { executable, store } = registration.installation;
      if (!this.#runtimePathExists(executable, "executable")) continue;
      if (!this.#runtimePathExists(posix.join(store, registration.hubEngine), "directory")) continue;
      if (!this.#runtimePathExists(registration.payload.path, "directory")) continue;
      runnable.set(registration.recipe.id, registration);
    }

    const registered: string[] = [];
    const unregistered: string[] = [];
    const existingRecipes = new Map(this.#store.listRecipes().map((recipe) => [recipe.id, recipe]));
    for (const recipe of existingRecipes.values()) {
      if (recipe.playbookId !== CRIT_PLAYBOOK_ID || runnable.has(recipe.id)) continue;
      this.#dematerialize(recipe.id, routes);
      existingRecipes.delete(recipe.id);
      unregistered.push(recipe.id);
    }

    if (runnable.size === 0) {
      if (this.#store.getEngine(CRIT_PLAYBOOK_ID)) this.#store.deleteEngine(CRIT_PLAYBOOK_ID);
      return { registered, unregistered };
    }

    this.#upsertEngine(runnable.values().next().value as CritModelRegistration);
    for (const registration of runnable.values()) {
      const existing = existingRecipes.get(registration.recipe.id);
      const recipe = this.#recipe(registration, existing);
      this.#store.upsertRecipe(recipe);
      routes?.upsertRecipe(recipe);
      if (!existing) registered.push(recipe.id);
    }
    return { registered, unregistered };
  }

  #readRegistrations(): Map<string, CritModelRegistration> {
    const registrations = new Map<string, CritModelRegistration>();
    for (const entry of readdirSync(this.#registrationRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const value = JSON.parse(readFileSync(join(this.#registrationRoot, entry.name), "utf8")) as unknown;
        if (validRegistration(value, this.#layout)) registrations.set(value.id, value);
      } catch { /* Malformed registrations do not authorize runtime execution. */ }
    }
    return registrations;
  }

  #recipe(registration: CritModelRegistration, existing?: Recipe): Recipe {
    const declared = registration.recipe;
    const { executable, store, environment } = registration.installation;
    const chatTemplateReasoning = detectChatTemplateReasoningControls(
      this.#chatTemplateReader({ distribution: this.#layout.distribution }, registration.payload.path),
    );
    return withLocalAgentCapacity({
      id: declared.id,
      playbookId: CRIT_PLAYBOOK_ID,
      displayName: existing?.displayName ?? declared.displayName,
      adapter: "openai-managed",
      modelId: declared.modelId,
      contextTokens: declared.contextTokens,
      capabilities: {
        chatCompletions: true,
        streaming: true,
        toolCalls: declared.toolCalls,
        responseFormat: false,
        minP: false,
        strictToolSchemas: declared.strictToolSchemas === true,
        maxConcurrentGenerations: 1,
        ...(chatTemplateReasoning ? { chatTemplateReasoning } : {}),
      },
      lifecycle: { loadPolicy: "onDemand", evictionPolicy: "never", idleTtlSeconds: 0, minimumResidencySeconds: 0 },
      configuration: {
        enginePath: `${this.#layout.engineRoot}/${CRIT_PLAYBOOK_ID}`,
        runtime: "linux-managed",
        runtimeId: this.#layout.id,
        command: executable,
        // The context is the one `crit pull` installed the engine at; crit
        // serve reads it from the store, so no {context} argument exists.
        // --lenient: Fitz's agent clients send OpenAI fields (user,
        // parallel_tool_calls) that a strict crit server refuses with 400.
        args: [
          "serve",
          "--engine", registration.hubEngine,
          "--store", store,
          "--host", "{host}",
          "--port", "{port}",
          "--model-name", "{model}",
          "--lenient",
        ],
        workingDirectory: ".",
        // /health answers while the engine loads; ready turns true once it
        // can generate. Kernels compile at a cold load, hence the long limit.
        healthPath: "/health",
        healthResponse: { ready: true },
        readinessTimeoutMs: 1_800_000,
        environment: { ...(environment ?? {}) },
        hubEngine: registration.hubEngine,
        engineRevision: registration.source.engineRevision,
      },
    });
  }

  #upsertEngine(registration: CritModelRegistration): void {
    const existing = this.#store.getEngine(CRIT_PLAYBOOK_ID);
    const now = new Date().toISOString();
    this.#store.upsertEngine({
      id: CRIT_PLAYBOOK_ID,
      folderName: CRIT_PLAYBOOK_ID,
      displayName: existing?.displayName ?? "crit",
      connectionMode: "managed",
      runtime: "linux-managed",
      runtimeId: this.#layout.id,
      baseUrl: "http://127.0.0.1",
      healthPath: "/health",
      launchCommand: registration.installation.executable,
      launchArguments: ["serve", "--engine", "{model}", "--host", "{host}", "--port", "{port}"],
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

function validRegistration(value: unknown, layout: ManagedLinuxRuntimeLayout): value is CritModelRegistration {
  if (!value || typeof value !== "object") return false;
  const registration = value as Partial<CritModelRegistration>;
  if (registration.schemaVersion !== 1 || registration.engine !== "crit" || !safeId(registration.id)) return false;
  if (typeof registration.hubEngine !== "string" || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i.test(registration.hubEngine)) return false;
  const engineRoot = `${layout.engineRoot}/${CRIT_PLAYBOOK_ID}`;
  const installation = registration.installation;
  if (!installation || !inside(installation.executable, engineRoot) || !inside(installation.store, engineRoot)) return false;
  if (installation.environment !== undefined && !validEnvironment(installation.environment)) return false;
  if (registration.payload?.backend !== "runtime-filesystem" || registration.payload.runtimeId !== layout.id) return false;
  if (!inside(registration.payload.path, `${layout.modelRoot}/${CRIT_PLAYBOOK_ID}`)) return false;
  const source = registration.source;
  if (!source || typeof source.repoId !== "string" || typeof source.revision !== "string" || !/^[a-f0-9]{7,64}$/i.test(String(source.engineRevision))) return false;
  const recipe = registration.recipe;
  return Boolean(recipe
    && recipe.id === registration.id
    && typeof recipe.displayName === "string" && recipe.displayName.trim()
    && safeId(recipe.modelId)
    && typeof recipe.contextTokens === "number" && Number.isSafeInteger(recipe.contextTokens) && recipe.contextTokens >= 2048
    && typeof recipe.toolCalls === "boolean"
    && (recipe.strictToolSchemas === undefined || typeof recipe.strictToolSchemas === "boolean"));
}

function validEnvironment(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, entry]) =>
    /^[A-Z_][A-Z0-9_]*$/.test(key) && typeof entry === "string" && /^[A-Za-z0-9_./:,=+-]*$/.test(entry));
}

function inside(path: unknown, root: string): path is string {
  if (typeof path !== "string" || !posix.isAbsolute(path)) return false;
  const child = posix.relative(root, posix.resolve(path));
  return child !== "" && !child.startsWith("..") && !posix.isAbsolute(child);
}

function safeId(value: unknown): value is string { return typeof value === "string" && /^[a-z0-9][a-z0-9._-]*$/i.test(value); }

function runtimePathExists(layout: ManagedLinuxRuntimeLayout, path: string, kind: "directory" | "executable"): boolean {
  if (process.platform !== "win32") return false;
  const flag = kind === "directory" ? "-d" : "-x";
  const result = spawnSync("wsl.exe", ["-d", layout.distribution, "-u", "root", "--", "test", flag, path], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 15_000,
  });
  return result.status === 0;
}
