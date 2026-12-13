import { describe, expect, it } from "vitest";
import type { Recipe } from "@fitz/protocol";
import { SqliteStore } from "@fitz/storage";
import { removeRetiredEngines } from "./retired-engines.js";

describe("retired engine cleanup", () => {
  it("removes retired engines with their recipes and routes and keeps crit, ComfyUI and cloud", () => {
    const store = SqliteStore.memory();
    for (const id of ["ninfer", "ninfer-ext", "llama.cpp", "crit", "comfyui"]) store.upsertEngine(engine(id));
    store.upsertRecipe(recipe("gguf-qwen", "llama.cpp", "openai-managed"));
    store.upsertRecipe(recipe("qwen-ninfer", "ninfer", "ninfer"));
    store.upsertRecipe(recipe("vllm-qwen", "vllm", "openai-managed"));
    store.upsertRecipe(recipe("ft-qwen", "freetoken", "openai-managed"));
    store.upsertRecipe(recipe("qwen4-crit", "crit", "openai-managed"));
    store.upsertRecipe(recipe("h3-video", "comfyui", "comfyui"));
    store.upsertRecipe(recipe("cloud-model", "consumer-connection", "openai-compatible"));
    store.upsertRoute({ id: "default", displayName: "Local", recipeId: "gguf-qwen", enabled: true, isDefault: true });
    store.upsertRoute({ id: "video", displayName: "Video", recipeId: "h3-video", enabled: true, kind: "video" });
    store.upsertRoute({ id: "consumer--owner--route--smart", displayName: "Smart", recipeId: "cloud-model", enabled: true });

    expect(removeRetiredEngines(store)).toEqual({
      engines: ["llama.cpp", "ninfer", "ninfer-ext"],
      recipes: ["ft-qwen", "gguf-qwen", "qwen-ninfer", "vllm-qwen"],
      routes: ["default"],
    });
    expect(store.listEngines().map((entry) => entry.id).sort()).toEqual(["comfyui", "crit"]);
    expect(store.listRecipes().map((entry) => entry.id)).toEqual(["cloud-model", "h3-video", "qwen4-crit"]);
    expect(store.listRoutes().map((entry) => entry.id).sort()).toEqual(["consumer--owner--route--smart", "video"]);
    expect(removeRetiredEngines(store)).toEqual({ engines: [], recipes: [], routes: [] });
  });
});

function engine(id: string) {
  const now = new Date(0).toISOString();
  return {
    id, folderName: id, displayName: id, connectionMode: "managed" as const, runtime: "linux-managed" as const, runtimeId: "inference-linux",
    baseUrl: "http://127.0.0.1", healthPath: "/health", launchCommand: `/llm/engines/${id}/serve`, launchArguments: [], workingDirectory: ".",
    createdAt: now, updatedAt: now,
  };
}

function recipe(id: string, playbookId: string, adapter: string): Recipe {
  return {
    id, playbookId, displayName: id, adapter, modelId: id, contextTokens: 32_768,
    capabilities: { chatCompletions: true, streaming: true, toolCalls: true, responseFormat: false, minP: false, maxConcurrentGenerations: 1 },
    lifecycle: { loadPolicy: "onDemand", evictionPolicy: "never", idleTtlSeconds: 0, minimumResidencySeconds: 0 },
    configuration: {},
  };
}
