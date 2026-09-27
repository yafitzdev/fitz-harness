import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ManagedOpenAIEngineAdapter } from "@fitz/adapter-openai-compatible";
import { RouteResolver } from "@fitz/inference-core";
import { SqliteStore } from "@fitz/storage";
import { discoverFreeTokenRuntimeTargets, FreeTokenModelReconciler } from "./freetoken-reconcile.js";
import { managedLinuxRuntimeLayout, managedLinuxRuntimeMap } from "./managed-linux-runtime.js";
import { resolveRuntimePaths } from "./runtime-paths.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("FreeToken model reconciliation", () => {
  it("materializes an external WSL FTW payload as a managed recipe", () => {
    const { store, paths } = fixture();
    writeRegistration(paths.modelRoot, registration());
    const runtimes = discoverFreeTokenRuntimeTargets(paths);
    const reconciler = new FreeTokenModelReconciler(store, paths, runtimes, {
      runtimePathExists: () => true,
      chatTemplateReader: () => `{% if enable_thinking is undefined or enable_thinking is true %}
        {% set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
        {% if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}{% endif %}
        {% if preserve_thinking is undefined or preserve_thinking is true %}{% endif %}`,
    });

    expect(reconciler.reconcile()).toEqual({ registered: ["qwen3.8-flash-next-nvfp4"], unregistered: [] });
    expect([...runtimes]).toEqual([["freetoken-wsl-lab", { distribution: "WSL-Lab", user: "yanfi" }]]);
    expect(store.getEngine("freetoken")).toEqual(expect.objectContaining({
      displayName: "FreeToken",
      runtime: "linux-managed",
      runtimeId: "freetoken-wsl-lab",
      healthPath: "/health",
    }));
    expect(store.listRecipes()).toEqual([expect.objectContaining({
      id: "qwen3.8-flash-next-nvfp4",
      playbookId: "freetoken",
      adapter: "openai-managed",
      modelId: "qwen3.8-flash-next",
      executionClass: "self_hosted",
      contextTokens: 131_072,
      capabilities: expect.objectContaining({
        toolCalls: true,
        maxConcurrentGenerations: 2,
        chatTemplateReasoning: {
          effort: { field: "reasoning_effort", values: { light: "low", normal: "medium", high: "xhigh" } },
          enabled: "enable_thinking",
          preserve: "preserve_thinking",
        },
        modalities: { input: ["text", "image"], output: [] },
      }),
      configuration: expect.objectContaining({
        runtimeId: "freetoken-wsl-lab",
        command: "/home/yanfi/.local/share/freetoken/venv/bin/ft",
        healthPath: "/health",
        healthResponse: { status: "ok", maintenance: "serving", model: "qwen3.8-flash-next" },
        readinessTimeoutMs: 900_000,
        environment: expect.objectContaining({
          HOME: "/home/yanfi",
          CUDA_HOME: "/home/yanfi/.local/share/freetoken/venv/lib/python3.12/site-packages/nvidia/cu13",
        }),
      }),
    })]);
    expect(store.listRecipes()[0]!.configuration.args).toEqual(expect.arrayContaining([
      "serve", "--model", "/home/yanfi/models/Qwen3.8-Flash-Next-NVFP4-FTW",
      "--served-model-name", "{model}", "--host", "{host}", "--port", "{port}",
      "--moe-cpu-layers", "auto", "--moe-cache-auto",
      "--max-running-requests", "2", "--expert-load", "parallel",
      "--max-seq-len-override", "{context}", "--kv-reserve-tokens", "131072",
      "--reasoning-parser", "qwen3", "--tool-call-parser", "qwen3_coder",
    ]));
    expect(store.listRecipes()[0]!.configuration.args).not.toEqual(expect.arrayContaining([
      "--moe-cache-size", "--ple-backend",
    ]));
    expect(store.listRoutes()).toEqual([]);
    store.close();
  });

  it("routes FreeToken through the canonical inference distribution", () => {
    const { store, paths } = fixture();
    const canonical = {
      ...registration(),
      runtime: { id: "inference-linux", distribution: "wsl-inference", user: "root", home: "/root" },
      installation: {
        root: "/llm/engines/freetoken/.venv",
        executable: "/llm/engines/freetoken/.venv/bin/ft",
        cudaHome: "/llm/engines/freetoken/.venv/lib/python3.12/site-packages/nvidia/cu13",
      },
      payload: { backend: "runtime-filesystem", runtimeId: "inference-linux", path: "/llm/models/freetoken/Qwen3.8-Flash-Next-NVFP4-FTW" },
    };
    writeRegistration(paths.modelRoot, canonical);
    const runtimes = new Map([...managedLinuxRuntimeMap(managedLinuxRuntimeLayout(paths)), ...discoverFreeTokenRuntimeTargets(paths)]);
    expect([...runtimes]).toEqual([["inference-linux", { distribution: "wsl-inference" }]]);
    const reconciler = new FreeTokenModelReconciler(store, paths, runtimes, { runtimePathExists: () => true, chatTemplateReader: () => undefined });
    expect(reconciler.reconcile()).toEqual({ registered: [canonical.id], unregistered: [] });
    expect(store.listRecipes()[0]!.configuration).toEqual(expect.objectContaining({
      enginePath: "/llm/engines/freetoken",
      command: "/llm/engines/freetoken/.venv/bin/ft",
      runtimeId: "inference-linux",
    }));
    store.close();
  });

  it("carries an updated pin budget through reconciliation into the WSL launch", async () => {
    const { store, paths } = fixture();
    const declared = registration();
    writeRegistration(paths.modelRoot, declared);
    const runtimes = discoverFreeTokenRuntimeTargets(paths);
    const reconciler = new FreeTokenModelReconciler(store, paths, runtimes, { runtimePathExists: () => true, chatTemplateReader: () => undefined });
    const adapter = new ManagedOpenAIEngineAdapter({ linuxRuntimes: runtimes, allocateManagedPort: async (_target, allocation) => allocation.port });
    reconciler.reconcile();
    const original = await adapter.buildLaunchSpec(store.listRecipes()[0]!, { host: "127.0.0.1", port: 19000 });
    expect(original.args.some((argument) => argument.startsWith("FREETOKEN_PIN_BUDGET_GB="))).toBe(false);

    writeRegistration(paths.modelRoot, {
      ...declared,
      recipe: { ...declared.recipe, serving: { ...declared.recipe.serving, moeStrategy: "offload", pinBudgetGb: 64 } },
    });
    reconciler.reconcile();
    const tuned = await adapter.buildLaunchSpec(store.listRecipes()[0]!, { host: "127.0.0.1", port: 19000 });
    expect(tuned.executable).toBe("wsl.exe");
    expect(tuned.args).toContain("FREETOKEN_PIN_BUDGET_GB=64");
    expect(tuned.args.slice(tuned.args.indexOf("--moe-strategy"), tuned.args.indexOf("--moe-strategy") + 2)).toEqual(["--moe-strategy", "offload"]);
    expect(tuned.args.slice(tuned.args.indexOf("--max-seq-len-override"), tuned.args.indexOf("--max-seq-len-override") + 2)).toEqual(["--max-seq-len-override", "131072"]);
    store.close();
  });

  it.each([0, -1, "64", null])("rejects invalid pin budget %s", (pinBudgetGb) => {
    const { store, paths } = fixture();
    const declared = registration();
    writeRegistration(paths.modelRoot, {
      ...declared,
      recipe: { ...declared.recipe, serving: { ...declared.recipe.serving, pinBudgetGb } },
    });
    expect(discoverFreeTokenRuntimeTargets(paths).size).toBe(0);
    store.close();
  });

  it("dematerializes its recipe and assigned routes when the external payload disappears", () => {
    const { store, paths } = fixture();
    writeRegistration(paths.modelRoot, registration());
    let present = true;
    const reconciler = new FreeTokenModelReconciler(store, paths, discoverFreeTokenRuntimeTargets(paths), {
      runtimePathExists: (_target, _path, kind) => kind === "executable" || present,
      chatTemplateReader: () => undefined,
    });
    reconciler.reconcile();
    store.upsertRoute({ id: "default", displayName: "Default", recipeId: "qwen3.8-flash-next-nvfp4", enabled: true });
    const routes = new RouteResolver(store.listRoutes(), store.listRecipes());

    present = false;
    expect(reconciler.reconcile(routes)).toEqual({ registered: [], unregistered: ["qwen3.8-flash-next-nvfp4"] });
    expect(store.listRecipes()).toEqual([]);
    expect(store.listRoutes()).toEqual([]);
    expect(store.getEngine("freetoken")).toBeUndefined();
    expect(() => routes.resolve("default")).toThrow();
    store.close();
  });

  it("ignores unsafe installations and conflicting runtime declarations", () => {
    const { store, paths } = fixture();
    writeRegistration(paths.modelRoot, registration(), "valid.json");
    writeRegistration(paths.modelRoot, {
      ...registration(),
      id: "unsafe",
      installation: { ...registration().installation, executable: "/usr/bin/sh" },
    }, "unsafe.json");
    writeRegistration(paths.modelRoot, registration("second", "other-user"), "conflict.json");

    expect(discoverFreeTokenRuntimeTargets(paths).size).toBe(0);
    expect(new FreeTokenModelReconciler(store, paths, new Map(), { runtimePathExists: () => true, chatTemplateReader: () => undefined }).reconcile())
      .toEqual({ registered: [], unregistered: [] });
    expect(store.listRecipes()).toEqual([]);
    store.close();
  });

  it("refreshes launch settings while preserving an administrator rename", () => {
    const { store, paths } = fixture();
    writeRegistration(paths.modelRoot, registration());
    const reconciler = new FreeTokenModelReconciler(store, paths, discoverFreeTokenRuntimeTargets(paths), { runtimePathExists: () => true, chatTemplateReader: () => undefined });
    reconciler.reconcile();
    const recipe = store.listRecipes()[0]!;
    store.upsertRecipe({ ...recipe, displayName: "My FreeToken", configuration: { ...recipe.configuration, command: "/stale/ft" } });

    expect(reconciler.reconcile()).toEqual({ registered: [], unregistered: [] });
    expect(store.listRecipes()[0]).toEqual(expect.objectContaining({
      displayName: "My FreeToken",
      configuration: expect.objectContaining({ command: "/home/yanfi/.local/share/freetoken/venv/bin/ft" }),
    }));
    store.close();
  });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "fitz-freetoken-reconcile-"));
  roots.push(root);
  const paths = resolveRuntimePaths({ FITZ_DATA_ROOT: join(root, "data"), FITZ_LLM_ROOT: join(root, "llm") });
  return { store: SqliteStore.memory(), paths };
}

function writeRegistration(modelRoot: string, value: unknown, name = "qwen.json"): void {
  const root = join(modelRoot, "freetoken");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, name), JSON.stringify(value));
}

function registration(id = "qwen3.8-flash-next-nvfp4", user = "yanfi") {
  return {
    schemaVersion: 1,
    id,
    engine: "freetoken",
    format: "ftw-nvfp4",
    runtime: { id: "freetoken-wsl-lab", distribution: "WSL-Lab", user, home: `/home/${user}` },
    installation: {
      root: "/home/yanfi/.local/share/freetoken/venv",
      executable: "/home/yanfi/.local/share/freetoken/venv/bin/ft",
      cudaHome: "/home/yanfi/.local/share/freetoken/venv/lib/python3.12/site-packages/nvidia/cu13",
    },
    source: { repoId: "nvidia/Qwen3.8-Flash-Next-NVFP4", revision: "fc694b5" },
    payload: { backend: "runtime-filesystem", runtimeId: "freetoken-wsl-lab", path: "/home/yanfi/models/Qwen3.8-Flash-Next-NVFP4-FTW" },
    recipe: {
      id,
      displayName: "Qwen 3.8 Flash Next · FreeToken",
      modelId: "qwen3.8-flash-next",
      contextTokens: 131_072,
      serving: {
        maxRunningRequests: 2,
        moeStrategy: "auto",
        moeCpuLayers: "auto",
        moeCache: "auto",
        expertLoad: "parallel",
        kvReserveTokens: 131_072,
      },
      toolCallParser: "qwen3_coder",
      reasoningParser: "qwen3",
    },
    files: 1_415,
    bytes: 131_000_000_000,
    sha256: "a".repeat(64),
  };
}
