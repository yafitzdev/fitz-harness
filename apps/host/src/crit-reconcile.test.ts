import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouteResolver } from "@fitz/inference-core";
import { SqliteStore } from "@fitz/storage";
import { CritModelReconciler } from "./crit-reconcile.js";
import { managedLinuxRuntimeLayout } from "./managed-linux-runtime.js";
import { resolveRuntimePaths } from "./runtime-paths.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("crit model reconciliation", () => {
  it("materializes an installed crit-hub engine as a managed Linux recipe", () => {
    const { store, paths, layout } = fixture();
    writeRegistration(paths.modelRoot, qwen4Registration(layout));
    const checked: string[] = [];
    const reconciler = new CritModelReconciler(store, paths, layout, {
      runtimePathExists: (path) => { checked.push(path); return true; },
      chatTemplateReader: () => "{% if enable_thinking %}{% endif %}",
    });

    expect(reconciler.reconcile()).toEqual({ registered: ["qwen4-35b-a3b-crit"], unregistered: [] });
    expect(checked).toEqual([
      `${layout.engineRoot}/crit/fitz/venv/bin/crit`,
      `${layout.engineRoot}/crit/fitz/engines/crit-labs/mtp-rate-captured-2k-chunks`,
      `${layout.modelRoot}/crit/RadixArk-Qwen4-35B-A3B-NVFP4`,
    ]);
    expect(store.getEngine("crit")).toEqual(expect.objectContaining({ displayName: "crit", runtime: "linux-managed", runtimeId: "inference-linux" }));
    const recipe = store.listRecipes()[0]!;
    expect(recipe).toEqual(expect.objectContaining({
      id: "qwen4-35b-a3b-crit",
      playbookId: "crit",
      adapter: "openai-managed",
      modelId: "qwen4-35b-a3b",
      contextTokens: 200_000,
      capabilities: expect.objectContaining({ toolCalls: true, strictToolSchemas: false, maxConcurrentGenerations: 3, chatTemplateReasoning: { enabled: "enable_thinking" } }),
      configuration: expect.objectContaining({
        command: `${layout.engineRoot}/crit/fitz/venv/bin/crit`,
        enginePath: `${layout.engineRoot}/crit`,
        healthPath: "/health",
        healthResponse: { ready: true },
        environment: { CRIT_CACHE_HOME: "/llm/sessions-cache/crit" },
      }),
    }));
    expect(recipe.configuration.args).toEqual([
      "serve", "--engine", "crit-labs/mtp-rate-captured-2k-chunks", "--store", `${layout.engineRoot}/crit/fitz/engines`,
      "--host", "{host}", "--port", "{port}", "--model-name", "{model}", "--lenient", "--max-concurrency", "3",
    ]);
    expect(store.listRoutes()).toEqual([]);
    store.close();
  });

  it("dematerializes the recipe and its routes when the installed engine disappears", () => {
    const { store, paths, layout } = fixture();
    writeRegistration(paths.modelRoot, qwen4Registration(layout));
    let installed = true;
    const reconciler = new CritModelReconciler(store, paths, layout, {
      runtimePathExists: (path) => installed || !path.includes("/engines/crit-labs/"),
      chatTemplateReader: () => undefined,
    });
    reconciler.reconcile();
    store.upsertRoute({ id: "local", displayName: "Local", recipeId: "qwen4-35b-a3b-crit", enabled: true });
    const routes = new RouteResolver(store.listRoutes(), store.listRecipes());

    installed = false;
    expect(reconciler.reconcile(routes)).toEqual({ registered: [], unregistered: ["qwen4-35b-a3b-crit"] });
    expect(store.listRecipes()).toEqual([]);
    expect(store.listRoutes()).toEqual([]);
    expect(store.getEngine("crit")).toBeUndefined();
    expect(() => routes.resolve("local")).toThrow();
    store.close();
  });

  it("ignores registrations that point outside the crit engine and model roots or carry unsafe values", () => {
    const { store, paths, layout } = fixture();
    const base = qwen4Registration(layout);
    writeRegistration(paths.modelRoot, { ...base, id: "a", recipe: { ...base.recipe, id: "a" }, installation: { ...base.installation, executable: "/usr/bin/crit" } }, "a.json");
    writeRegistration(paths.modelRoot, { ...base, id: "b", recipe: { ...base.recipe, id: "b" }, payload: { ...base.payload, path: `${layout.modelRoot}/vllm/qwen` } }, "b.json");
    writeRegistration(paths.modelRoot, { ...base, id: "c", recipe: { ...base.recipe, id: "c" }, hubEngine: "crit-labs/x;rm -rf /" }, "c.json");
    writeRegistration(paths.modelRoot, { ...base, id: "d", recipe: { ...base.recipe, id: "d" }, installation: { ...base.installation, environment: { PATH: "$(id)" } } }, "d.json");

    expect(new CritModelReconciler(store, paths, layout, { runtimePathExists: () => true, chatTemplateReader: () => undefined }).reconcile())
      .toEqual({ registered: [], unregistered: [] });
    expect(store.listRecipes()).toEqual([]);
    store.close();
  });

  it("refreshes the launch contract while keeping a user rename", () => {
    const { store, paths, layout } = fixture();
    writeRegistration(paths.modelRoot, qwen4Registration(layout));
    const reconciler = new CritModelReconciler(store, paths, layout, { runtimePathExists: () => true, chatTemplateReader: () => undefined });
    reconciler.reconcile();
    const recipe = store.listRecipes()[0]!;
    store.upsertRecipe({ ...recipe, displayName: "Qwen4 fast", configuration: { ...recipe.configuration, command: "/stale/crit" } });

    expect(reconciler.reconcile()).toEqual({ registered: [], unregistered: [] });
    expect(store.listRecipes()[0]).toEqual(expect.objectContaining({
      displayName: "Qwen4 fast",
      configuration: expect.objectContaining({ command: `${layout.engineRoot}/crit/fitz/venv/bin/crit` }),
    }));
    store.close();
  });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fitz-crit-reconcile-")); roots.push(root);
  const paths = resolveRuntimePaths({ FITZ_DATA_ROOT: join(root, "data"), FITZ_LLM_ROOT: join(root, "llm") });
  return { store: SqliteStore.memory(), paths, layout: managedLinuxRuntimeLayout(paths) };
}

function writeRegistration(modelRoot: string, value: unknown, name = "qwen4.json"): void {
  const root = join(modelRoot, "crit");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, name), JSON.stringify(value));
}

function qwen4Registration(layout: { engineRoot: string; modelRoot: string }) {
  return {
    schemaVersion: 1,
    id: "qwen4-35b-a3b-crit",
    engine: "crit",
    hubEngine: "crit-labs/mtp-rate-captured-2k-chunks",
    installation: {
      executable: `${layout.engineRoot}/crit/fitz/venv/bin/crit`,
      store: `${layout.engineRoot}/crit/fitz/engines`,
      environment: { CRIT_CACHE_HOME: "/llm/sessions-cache/crit" },
    },
    source: { repoId: "RadixArk/Qwen4-35B-A3B-NVFP4", revision: "b5e5f103d0413640b83981af5b9cb932fd0e6d53", engineRevision: "75a49f76481f845423d532fe967cc6f7caadcdb2" },
    payload: { backend: "runtime-filesystem", runtimeId: "inference-linux", path: `${layout.modelRoot}/crit/RadixArk-Qwen4-35B-A3B-NVFP4` },
    recipe: { id: "qwen4-35b-a3b-crit", displayName: "Qwen4 35B A3B · crit", modelId: "qwen4-35b-a3b", contextTokens: 200_000, toolCalls: true },
  };
}
