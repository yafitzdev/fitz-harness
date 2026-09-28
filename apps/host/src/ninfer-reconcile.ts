import type { SqliteStore } from "@fitz/storage";
import type { Recipe } from "@fitz/protocol";
import type { RouteResolver } from "@fitz/inference-core";
import { createNInferPlaybook } from "./ninfer-playbook.js";
import {
  NINFER_MODEL_PROFILES,
  ninferProfileDiscoveryFileNames,
  ninferProfileExecutable,
  QWEN36_35B_RECIPE_ID,
  QWEN38_GROUPWISE_RECIPE_ID,
} from "./ninfer-model-profiles.js";
import type { NInferRuntimeLayout } from "./ninfer-runtime.js";

/** Well-known media route ids created by `ensureMediaRoutes` (model-management-routes.ts).
 *  The ninfer boot reconcile deletes every route that is not a consumer route or
 *  a ninfer template; without this exemption the image/video/audio routes would
 *  be wiped at every boot and assignments lost (§5.2). */
const NINFER_MEDIA_ROUTE_EXEMPTIONS = new Set(["image", "video", "audio"]);
const RETIRED_NINFER_RECIPES = new Map([
  ["qwen38-27b-mtp3-16k-vision-c2", QWEN38_GROUPWISE_RECIPE_ID],
  ["qwen38-27b-mtp3-128k-vision-c3", QWEN38_GROUPWISE_RECIPE_ID],
  ["qwen38-27b-mtp3-agent-pool-c3", QWEN38_GROUPWISE_RECIPE_ID],
  ["qwen36-27b-mtp3-100k", QWEN36_35B_RECIPE_ID],
]);

/** Runs before `createHost()` in ninfer mode: additively materializes current
 * recipes, refreshes their canonical configuration, migrates explicitly retired
 * recipe ids, and prunes routes outside the current route contract. */
export function reconcileNInferConfiguration(
  store: SqliteStore,
  runtime: NInferRuntimeLayout,
  availableModelFiles: ReadonlySet<string> = new Set(NINFER_MODEL_PROFILES.flatMap(ninferProfileDiscoveryFileNames)),
): void {
  const playbook = createNInferPlaybook(runtime, availableModelFiles);
  for (const engineId of new Set(playbook.recipes.map((recipe) => recipe.playbookId))) {
    const profile = NINFER_MODEL_PROFILES.find((profile) => profile.engineId === engineId)!;
    const previous = store.getEngine(engineId);
    const now = new Date().toISOString();
    store.upsertEngine({
      ...previous,
      id: engineId,
      folderName: engineId,
      displayName: previous?.displayName ?? engineId,
      connectionMode: "managed",
      runtime: "linux-managed",
      runtimeId: runtime.id,
      baseUrl: "http://127.0.0.1",
      healthPath: "/health",
      launchCommand: ninferProfileExecutable(profile, runtime.engineRoot),
      launchArguments: previous?.launchArguments ?? [],
      workingDirectory: `${runtime.engineRoot}/${engineId}`,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    });
  }
  const existingEngine = store.getEngine(playbook.id);
  if (existingEngine?.launchCommand?.includes("/environments/ninfer/")) {
    store.upsertEngine({ ...existingEngine, launchCommand: runtime.executable, updatedAt: new Date().toISOString() });
  }
  const existingRecipes = store.listRecipes();
  for (const template of playbook.recipes) {
    const persisted = existingRecipes.find((recipe) => recipe.id === template.id);
    const existing = persisted ? withoutLegacyAgentTopology(persisted) : undefined;
    if (!existing) {
      store.upsertRecipe(template);
      continue;
    }
    if (existing.adapter !== "ninfer") continue;
    const profile = NINFER_MODEL_PROFILES.find((candidate) => candidate.recipeId === existing.id);
    const {
      runtimeDistribution: _discardedDistribution,
      workerContextTokens: _legacyWorkerContext,
      maxLocalWorkers: _legacyWorkerCount,
      kvHeadroomMiB: _retiredKvHeadroom,
      ...currentConfiguration
    } = existing.configuration;
    store.upsertRecipe({
      ...existing,
      playbookId: template.playbookId,
      displayName: profile && [profile.displayName, profile.legacyDisplayName].includes(existing.displayName)
        ? template.displayName
        : existing.displayName,
      adapter: template.adapter,
      modelId: template.modelId,
      contextTokens: template.contextTokens,
      capabilities: template.capabilities,
      lifecycle: template.lifecycle,
      configuration: { ...currentConfiguration, ...template.configuration },
    });
  }
  const templates = playbook.routes;
  const existingRoutes = store.listRoutes();
  const existingById = new Map(existingRoutes.map((route) => [route.id, route]));
  const availableNInferRecipeIds = new Set(playbook.recipes.map((recipe) => recipe.id));
  const recipesById = new Map(store.listRecipes().map((recipe) => [recipe.id, recipe]));
  for (const route of existingRoutes) {
    if (!route.id.startsWith("consumer--") && !NINFER_MEDIA_ROUTE_EXEMPTIONS.has(route.id) && !templates.some((template) => template.id === route.id)) store.deleteRoute(route.id);
  }
  for (const template of templates) {
    const existing = existingById.get(template.id);
    const selectedRecipeId = existing ? (RETIRED_NINFER_RECIPES.get(existing.recipeId) ?? existing.recipeId) : undefined;
    const selectedRecipe = selectedRecipeId ? recipesById.get(selectedRecipeId) : undefined;
    const selectedIsRunnable = selectedRecipe !== undefined
      && (selectedRecipe.adapter !== "ninfer" || availableNInferRecipeIds.has(selectedRecipe.id));
    const recipeId = selectedIsRunnable ? selectedRecipeId! : template.recipeId;
    store.upsertRoute({ ...template, recipeId });
  }
  const referencedRecipeIds = new Set(store.listRoutes().map((route) => route.recipeId));
  for (const retiredRecipeId of RETIRED_NINFER_RECIPES.keys()) {
    if (!referencedRecipeIds.has(retiredRecipeId)) store.deleteRecipe(retiredRecipeId);
  }
  const knownRecipeIds = new Set(NINFER_MODEL_PROFILES.map((profile) => profile.recipeId));
  for (const recipe of store.listRecipes()) {
    if (recipe.adapter === "ninfer" && knownRecipeIds.has(recipe.id) && !availableNInferRecipeIds.has(recipe.id) && !referencedRecipeIds.has(recipe.id)) {
      store.deleteRecipe(recipe.id);
    }
  }
}

function withoutLegacyAgentTopology(recipe: Recipe): Recipe {
  const { agentTopology: _legacy, ...current } = recipe as Recipe & { agentTopology?: unknown };
  return current;
}

/** Startup discovers NInfer artifacts once. A model can finish downloading while
 * the host is running, so refresh the catalog when a new known file appears. */
export class NInferModelCatalog {
  #observedFiles: Set<string>;

  constructor(
    private readonly store: SqliteStore,
    private readonly runtime: NInferRuntimeLayout,
    initialFiles: ReadonlySet<string>,
  ) {
    this.#observedFiles = new Set(initialFiles);
  }

  refreshIfNewFiles(routes: RouteResolver, availableFiles: ReadonlySet<string>): boolean {
    if (![...availableFiles].some((fileName) => !this.#observedFiles.has(fileName))) return false;
    reconcileNInferConfiguration(this.store, this.runtime, availableFiles);

    // RouteResolver is a snapshot, separate from SQLite. Keep it in sync so
    // management/status can list the newly registered recipe immediately.
    const recipes = this.store.listRecipes();
    const recipeIds = new Set(recipes.map((recipe) => recipe.id));
    for (const recipe of routes.listRecipes()) if (!recipeIds.has(recipe.id)) routes.deleteRecipe(recipe.id);
    for (const recipe of recipes) routes.upsertRecipe(recipe);
    const persistedRoutes = this.store.listRoutes();
    const routeIds = new Set(persistedRoutes.map((route) => route.id));
    for (const route of routes.listRoutes(true)) if (!routeIds.has(route.id)) routes.deleteRoute(route.id);
    for (const route of persistedRoutes) routes.upsertRoute(route);

    this.#observedFiles = new Set(availableFiles);
    return true;
  }
}
