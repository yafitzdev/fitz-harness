import { buildCurrentNInferRecipe } from "@fitz/adapter-ninfer";
import type { Recipe, Route } from "@fitz/protocol";
import {
  installedNInferProfileFile,
  NINFER_MODEL_PROFILES,
  ninferProfileDiscoveryFileNames,
  ninferProfileExecutable,
  ninferModelRoot,
  type NInferModelProfile,
} from "./ninfer-model-profiles.js";
import type { NInferRuntimeLayout } from "./ninfer-runtime.js";

export const NINFER_PLAYBOOK_ID = "ninfer";

export interface NInferPlaybook {
  id: string;
  displayName: string;
  recipes: Recipe[];
  routes: Route[];
}

export function createNInferPlaybook(
  runtime: NInferRuntimeLayout,
  availableModelFiles: ReadonlySet<string> = new Set(NINFER_MODEL_PROFILES.flatMap(ninferProfileDiscoveryFileNames)),
): NInferPlaybook {
  const recipes = NINFER_MODEL_PROFILES
    .flatMap((profile) => {
      const fileName = installedNInferProfileFile(profile, availableModelFiles);
      return fileName ? [recipe(profile, fileName, runtime)] : [];
    });
  const routes: Route[] = recipes.length > 0 ? [
    {
      id: "default",
      displayName: "Local",
      description: "Primary route",
      recipeId: recipes[0]!.id,
      enabled: true,
      isDefault: true,
    },
  ] : [];
  return { id: NINFER_PLAYBOOK_ID, displayName: "ninfer", recipes, routes };
}

function recipe(
  profile: NInferModelProfile,
  fileName: string,
  runtime: NInferRuntimeLayout,
): Recipe {
  const value = buildCurrentNInferRecipe(
    profile.recipeId,
    profile.modelId,
    `${ninferModelRoot(profile.engineId, runtime.guestRoot)}/${fileName}`,
    profile.draftTokens,
    ninferProfileExecutable(profile, runtime.engineRoot),
    {
      maxContext: profile.maxContextTokens,
      kvCapacity: profile.kvCapacityTokens,
      maxConcurrency: profile.maxConcurrency,
      lmHeadDraft: profile.lmHeadDraft,
      speculativeMode: profile.speculativeMode ?? "mtp",
      vision: profile.vision,
      thinking: true,
      kvDtype: profile.kvDtype,
    },
  );
  return {
    ...value,
    // The agent must budget against the serving limit, not the checkpoint's
    // architectural ceiling. Shared KV capacity is discovered separately.
    contextTokens: Math.min(profile.modelContextTokens, profile.maxContextTokens),
    playbookId: profile.engineId,
    displayName: fileName === profile.fileName ? profile.displayName : profile.legacyDisplayName ?? profile.displayName,
    lifecycle: { ...value.lifecycle, evictionPolicy: "never", idleTtlSeconds: 0, minimumResidencySeconds: 0 },
    configuration: {
      ...value.configuration,
      ...(profile.extraArgs ? { extraArgs: [...profile.extraArgs] } : {}),
      readinessTimeoutMs: profile.readinessTimeoutMs,
      requestLogJsonl: `${runtime.guestRoot}/logs/${profile.engineId}-requests.jsonl`,
      runtimeId: runtime.id,
      engineRef: `llm://engines/${profile.engineId}`,
      modelRef: `llm://models/${profile.registrationId}`,
    },
  };
}
