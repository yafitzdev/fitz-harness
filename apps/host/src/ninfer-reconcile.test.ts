import { describe, expect, it } from "vitest";
import { SqliteStore } from "@fitz/storage";
import { RouteResolver } from "@fitz/inference-core";
import { createNInferPlaybook } from "./ninfer-playbook.js";
import { QWEN36_35B_RECIPE_ID, QWEN38_GROUPWISE_RECIPE_ID, QWEN38_NVFP4_RECIPE_ID } from "./ninfer-model-profiles.js";
import { NInferModelCatalog, reconcileNInferConfiguration } from "./ninfer-reconcile.js";

const runtime = {
  id: "inference-linux",
  distribution: "Fitz-Inference",
  hostRoot: "C:\\Users\\tester\\.llm\\runtimes\\inference-linux",
  guestRoot: "/opt/fitz/llm",
  engineRoot: "/opt/fitz/llm/engines",
  logRoot: "/opt/fitz/llm/logs",
  modelRoot: "/opt/fitz/llm/models/ninfer",
  executable: "/opt/fitz/llm/engines/ninfer/build/apps/ninfer-serve",
};

describe("reconcileNInferConfiguration", () => {
  it("migrates Flash Next ownership while preserving its selected route and display name", () => {
    const store = SqliteStore.memory();
    try {
      const current = createNInferPlaybook(runtime).recipes.find((recipe) => recipe.modelId === "qwen3.8-flash-next")!;
      store.upsertRecipe({ ...current, contextTokens: 262_144, playbookId: "ninfer", displayName: "My Flash Next", configuration: {
        ...current.configuration, maxContext: 32_768, artifact: `${runtime.modelRoot}/qwen3_8_flash_next_nvfp4.ninfer`,
      } });
      store.upsertRoute({ id: "default", displayName: "Local", recipeId: current.id, enabled: true, isDefault: true });
      reconcileNInferConfiguration(store, runtime);
      expect(store.listRecipes().find((recipe) => recipe.id === current.id)).toMatchObject({
        playbookId: "ninfer-ext", adapter: "ninfer", displayName: "My Flash Next",
        contextTokens: 131_072,
        capabilities: { maxConcurrentGenerations: 1 },
        configuration: {
          artifact: `${runtime.guestRoot}/models/ninfer-ext/qwen3_8_flash_next_nvfp4.ninfer`,
          maxContext: 131_072, maxConcurrency: 1, speculativeMode: "none",
          extraArgs: ["--ngram-residency", "stream", "--host-cache-mib", "5120", "--expert-cache", "auto"],
        },
      });
      expect(store.getEngine("ninfer-ext")).toMatchObject({ folderName: "ninfer-ext", launchCommand: `${runtime.engineRoot}/ninfer-ext/build/apps/ninfer-serve` });
      expect(store.getEngine("ninfer")).toMatchObject({ folderName: "ninfer", launchCommand: runtime.executable });
      expect(store.listRoutes().find((route) => route.id === "default")?.recipeId).toBe(current.id);
    } finally { store.close(); }
  });

  it("registers an artifact downloaded after startup in both SQLite and the live resolver", () => {
    const store = SqliteStore.memory();
    try {
      const initialFiles = new Set(["qwen3_8_27b_nvfp4.ninfer"]);
      reconcileNInferConfiguration(store, runtime, initialFiles);
      const routes = new RouteResolver(store.listRoutes(), store.listRecipes());
      const catalog = new NInferModelCatalog(store, runtime, initialFiles);
      const newFiles = new Set([...initialFiles, "qwen3_6_35b_a3b.ninfer"]);

      expect(routes.listRecipes().some((recipe) => recipe.id === QWEN36_35B_RECIPE_ID)).toBe(false);
      expect(catalog.refreshIfNewFiles(routes, newFiles)).toBe(true);
      expect(store.listRecipes().find((recipe) => recipe.id === QWEN36_35B_RECIPE_ID)?.configuration.artifact)
        .toBe(`${runtime.modelRoot}/qwen3_6_35b_a3b.ninfer`);
      expect(routes.listRecipes().find((recipe) => recipe.id === QWEN36_35B_RECIPE_ID)?.displayName)
        .toBe("Qwen 3.6 35B A3B · Best");
      expect(catalog.refreshIfNewFiles(routes, newFiles)).toBe(false);
    } finally {
      store.close();
    }
  });

  it("publishes only installed models and repairs a route assigned to a missing artifact", () => {
    const store = SqliteStore.memory();
    try {
      const full = createNInferPlaybook(runtime);
      for (const recipe of full.recipes) store.upsertRecipe(recipe);
      store.upsertRoute({ id: "default", displayName: "Local", recipeId: QWEN36_35B_RECIPE_ID, enabled: true, isDefault: true });

      reconcileNInferConfiguration(store, runtime, new Set(["qwen3_8_27b_nvfp4.ninfer"]));

      expect(store.listRecipes().filter((recipe) => recipe.adapter === "ninfer").map((recipe) => recipe.id)).toEqual([
        QWEN38_NVFP4_RECIPE_ID,
      ]);
      expect(store.listRoutes().find((route) => route.id === "default")?.recipeId).toBe(QWEN38_NVFP4_RECIPE_ID);
    } finally {
      store.close();
    }
  });

  it("upgrades every NInfer model to the global runtime policy", () => {
    const store = SqliteStore.memory();
    try {
      const current = createNInferPlaybook(runtime).recipes.find((recipe) => recipe.modelId === "qwen3.6-35b-a3b")!;
      store.upsertRecipe({
        ...current,
        displayName: "My renamed Qwen",
        capabilities: { ...current.capabilities, maxConcurrentGenerations: 1 },
        configuration: { ...current.configuration, maxConcurrency: 1 },
      });

      reconcileNInferConfiguration(store, runtime);

      expect(store.listRecipes().find((recipe) => recipe.id === current.id)).toMatchObject({
        displayName: "My renamed Qwen",
        capabilities: { maxConcurrentGenerations: 3 },
        configuration: { maxConcurrency: 3, kvCapacity: "auto", maxContext: 131_072, thinking: true },
      });
      expect(store.listRecipes().find((recipe) => recipe.id === current.id)).not.toHaveProperty("agentTopology");
    } finally {
      store.close();
    }
  });

  it("repairs a Qwen 3.6 recipe pointing at the incompatible NVFP4 export", () => {
    const store = SqliteStore.memory();
    try {
      const official = "qwen3_6_35b_a3b.ninfer";
      const unsupported = "Qwen3.6-35B-A3B-NVFP4-ninfer-v3.ninfer";
      const recipe = createNInferPlaybook(runtime, new Set([official])).recipes[0]!;
      store.upsertRecipe({
        ...recipe,
        displayName: "Qwen 3.6 35B A3B · NVFP4 · Best",
        configuration: { ...recipe.configuration, artifact: `${runtime.modelRoot}/${unsupported}` },
      });
      store.upsertRoute({ id: "default", displayName: "Local", recipeId: recipe.id, enabled: true, isDefault: true });

      reconcileNInferConfiguration(store, runtime, new Set([official, unsupported]));

      expect(store.listRecipes().find((value) => value.id === recipe.id)?.configuration.artifact).toBe(`${runtime.modelRoot}/${official}`);
      expect(store.listRecipes().find((value) => value.id === recipe.id)?.displayName).toBe("Qwen 3.6 35B A3B · Best");
      expect(store.listRoutes().find((route) => route.id === "default")?.recipeId).toBe(recipe.id);
    } finally {
      store.close();
    }
  });

  it("replaces unsafe automatic KV sizing for the NVFP4 worker pool", () => {
    const store = SqliteStore.memory();
    try {
      const current = createNInferPlaybook(runtime).recipes.find((recipe) => recipe.id === QWEN38_NVFP4_RECIPE_ID)!;
      store.upsertRecipe({
        ...current,
        configuration: { ...current.configuration, kvCapacity: "auto" },
      });

      reconcileNInferConfiguration(store, runtime);

      expect(store.listRecipes().find((recipe) => recipe.id === QWEN38_NVFP4_RECIPE_ID)).toMatchObject({
        configuration: { maxContext: 131_072, kvCapacity: 131_072, maxConcurrency: 3 },
      });
    } finally {
      store.close();
    }
  });

  it("removes the retired Qwen 3.6 27B recipe and migrates its route to 35B", () => {
    const store = SqliteStore.memory();
    try {
      const replacement = createNInferPlaybook(runtime).recipes.find((recipe) => recipe.id === QWEN36_35B_RECIPE_ID)!;
      store.upsertRecipe({ ...replacement, id: "qwen36-27b-mtp3-100k", modelId: "qwen3.6-27b" });
      store.upsertRoute({ id: "default", displayName: "Local", recipeId: "qwen36-27b-mtp3-100k", enabled: true, isDefault: true });

      reconcileNInferConfiguration(store, runtime);

      expect(store.listRoutes().find((route) => route.id === "default")?.recipeId).toBe(QWEN36_35B_RECIPE_ID);
      expect(store.listRecipes().some((recipe) => recipe.id === "qwen36-27b-mtp3-100k")).toBe(false);
    } finally {
      store.close();
    }
  });

  it("migrates the retired Qwen route and removes every legacy allocation field", () => {
    const store = SqliteStore.memory();
    try {
      const current = createNInferPlaybook(runtime).recipes[0]!;
      store.upsertRecipe({
        ...current,
        id: "qwen38-27b-mtp3-16k-vision-c2",
        contextTokens: 16_384,
        capabilities: { ...current.capabilities, maxConcurrentGenerations: 2 },
        configuration: {
          ...current.configuration,
          maxContext: 16_384,
          kvCapacity: 150_000,
          kvHeadroomMiB: 800,
          maxConcurrency: 2,
          workerContextTokens: 64_000,
          maxLocalWorkers: 2,
        },
      });
      store.upsertRoute({
        id: "default",
        displayName: "Local",
        recipeId: "qwen38-27b-mtp3-16k-vision-c2",
        enabled: true,
        isDefault: true,
      });

      reconcileNInferConfiguration(store, runtime);

      const recipe = store.listRecipes().find((candidate) => candidate.id === QWEN38_GROUPWISE_RECIPE_ID);
      expect(recipe).toMatchObject({
        contextTokens: 131_072,
        capabilities: { maxConcurrentGenerations: 1 },
        configuration: {
          maxContext: 131_072,
          kvCapacity: "auto",
          maxConcurrency: 1,
          kvDtype: "bf16",
        },
      });
      expect(recipe).not.toHaveProperty("agentTopology");
      expect(recipe?.configuration).not.toHaveProperty("workerContextTokens");
      expect(recipe?.configuration).not.toHaveProperty("maxLocalWorkers");
      expect(recipe?.configuration).not.toHaveProperty("kvHeadroomMiB");
      expect(store.listRoutes().find((route) => route.id === "default")?.recipeId).toBe(QWEN38_GROUPWISE_RECIPE_ID);
      expect(store.listRecipes().some((candidate) => candidate.id === "qwen38-27b-mtp3-16k-vision-c2")).toBe(false);
    } finally {
      store.close();
    }
  });
});
