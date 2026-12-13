import type { SqliteStore } from "@fitz/storage";

/** Local engines Fitz no longer hosts. Only crit and ComfyUI remain. */
export const RETIRED_ENGINE_IDS: ReadonlySet<string> = new Set(["ninfer", "ninfer-ext", "llama.cpp", "vllm", "freetoken"]);
const RETIRED_ADAPTER_IDS: ReadonlySet<string> = new Set(["ninfer", "llama-cpp"]);

export interface RetiredEngineCleanup {
  engines: string[];
  recipes: string[];
  routes: string[];
}

/** Removes the engine registrations, recipes and routes that a retired engine
 * left in an existing database. Engine checkouts and model payloads in the
 * inference registry are never touched. A Default route that pointed at a
 * removed recipe is deleted too; the host's Default invariant then reassigns
 * it to an installed local text recipe. */
export function removeRetiredEngines(store: SqliteStore): RetiredEngineCleanup {
  const recipes = store.listRecipes()
    .filter((recipe) => RETIRED_ENGINE_IDS.has(recipe.playbookId) || RETIRED_ADAPTER_IDS.has(recipe.adapter))
    .map((recipe) => recipe.id);
  const removedRecipes = new Set(recipes);
  const routes = store.listRoutes().filter((route) => removedRecipes.has(route.recipeId)).map((route) => route.id);
  for (const routeId of routes) store.deleteRoute(routeId);
  for (const recipeId of recipes) store.deleteRecipe(recipeId);
  const engines = store.listEngines().filter((engine) => RETIRED_ENGINE_IDS.has(engine.id)).map((engine) => engine.id);
  for (const engineId of engines) store.deleteEngine(engineId);
  return { engines, recipes, routes };
}
