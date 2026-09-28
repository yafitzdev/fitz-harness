import {
  LOCAL_MAIN_CONTEXT_TOKENS,
  LOCAL_MAX_CONCURRENT_AGENTS,
} from "@fitz/protocol";

export type NInferKvDtype = "int8" | "bf16" | "fp8";

export interface NInferModelProfile {
  registrationId: string;
  engineId: string;
  recipeId: string;
  displayName: string;
  legacyDisplayName?: string;
  modelId: string;
  fileName: string;
  legacyFileNames?: readonly string[];
  companionFileNames?: readonly string[];
  draftTokens: number;
  speculativeMode?: "mtp" | "none";
  extraArgs?: readonly string[];
  lmHeadDraft: boolean;
  maxContextTokens: number;
  kvCapacityTokens: number | "auto";
  modelContextTokens: number;
  maxConcurrency: number;
  kvDtype: NInferKvDtype;
  vision: boolean;
  readinessTimeoutMs: number;
}

export const QWEN38_GROUPWISE_RECIPE_ID = "qwen38-27b-groupwise-bf16-main";
export const QWEN38_NVFP4_RECIPE_ID = "qwen38-27b-nvfp4-q8-agent-pool";
export const QWEN36_35B_RECIPE_ID = "qwen36-35b-a3b-mtp4-100k";
// Keep the original persisted ID so existing chats and route selections survive profile fixes.
export const QWEN38_FLASH_NEXT_RECIPE_ID = "qwen38-flash-next-nvfp4-mtp7-64k";

/** Only list artifact filenames known to work with the managed NInfer build. */
export function installedNInferProfileFile(profile: NInferModelProfile, availableFiles: ReadonlySet<string>): string | undefined {
  return ninferProfileFileNames(profile).find((fileName) =>
    availableFiles.has(fileName)
    && (fileName !== profile.fileName || (profile.companionFileNames ?? []).every((companion) => availableFiles.has(companion)))
  );
}

export function ninferProfileFileNames(profile: NInferModelProfile): readonly string[] {
  return [profile.fileName, ...(profile.legacyFileNames ?? [])];
}

export function ninferProfileDiscoveryFileNames(profile: NInferModelProfile): readonly string[] {
  return [...ninferProfileFileNames(profile), ...(profile.companionFileNames ?? [])];
}

export function ninferProfileExecutable(profile: NInferModelProfile, engineRoot: string): string {
  return `${engineRoot}/${profile.engineId}/build/apps/ninfer-serve`;
}

export function ninferModelRoot(engineId: string, guestRoot: string): string {
  return `${guestRoot}/models/${engineId}`;
}

/** Deployment policy for every managed NInfer artifact. This is the single
 * authority used by runtime discovery and recipe construction. */
export const NINFER_MODEL_PROFILES: readonly NInferModelProfile[] = [
  {
    registrationId: "qwen3.8-27b",
    engineId: "ninfer",
    recipeId: QWEN38_GROUPWISE_RECIPE_ID,
    displayName: "Qwen 3.8 27B · Groupwise · BF16 KV · Main only",
    modelId: "qwen3.8-27b",
    fileName: "qwen3_8_27b.ninfer",
    draftTokens: 4,
    lmHeadDraft: true,
    maxContextTokens: LOCAL_MAIN_CONTEXT_TOKENS,
    kvCapacityTokens: "auto",
    modelContextTokens: 262_144,
    maxConcurrency: 1,
    kvDtype: "bf16",
    vision: true,
    readinessTimeoutMs: 180_000,
  },
  {
    registrationId: "qwen3.8-27b-nvfp4",
    engineId: "ninfer",
    recipeId: QWEN38_NVFP4_RECIPE_ID,
    displayName: "Qwen 3.8 27B · NVFP4 · Q8 KV · Workers",
    modelId: "qwen3.8-27b-nvfp4",
    fileName: "qwen3_8_27b_nvfp4.ninfer",
    draftTokens: 4,
    lmHeadDraft: true,
    maxContextTokens: LOCAL_MAIN_CONTEXT_TOKENS,
    // Automatic sizing leaves only NInfer's generic CUDA headroom. Under
    // WSL/WDDM that lets desktop allocations evict model pages over PCIe.
    // One full local context still admits three ordinary worker contexts.
    kvCapacityTokens: LOCAL_MAIN_CONTEXT_TOKENS,
    modelContextTokens: 262_144,
    maxConcurrency: LOCAL_MAX_CONCURRENT_AGENTS,
    kvDtype: "int8",
    vision: true,
    readinessTimeoutMs: 180_000,
  },
  {
    registrationId: "qwen3.6-35b-a3b",
    engineId: "ninfer",
    recipeId: QWEN36_35B_RECIPE_ID,
    displayName: "Qwen 3.6 35B A3B · Best",
    legacyDisplayName: "Qwen 3.6 35B A3B · NVFP4 · Best",
    modelId: "qwen3.6-35b-a3b",
    fileName: "qwen3_6_35b_a3b.ninfer",
    draftTokens: 4,
    lmHeadDraft: true,
    maxContextTokens: LOCAL_MAIN_CONTEXT_TOKENS,
    kvCapacityTokens: "auto",
    modelContextTokens: 262_144,
    maxConcurrency: LOCAL_MAX_CONCURRENT_AGENTS,
    kvDtype: "int8",
    vision: false,
    readinessTimeoutMs: 180_000,
  },
  {
    registrationId: "qwen3.8-flash-next-nvfp4",
    engineId: "ninfer-ext",
    recipeId: QWEN38_FLASH_NEXT_RECIPE_ID,
    displayName: "Qwen 3.8 Flash Next · Qwen4 · NVFP4 · Best",
    modelId: "qwen3.8-flash-next",
    fileName: "qwen3_8_flash_next_nvfp4.ninfer",
    companionFileNames: [
      "qwen3_8_flash_next_nvfp4.ninfer.part-0001",
      "qwen3_8_flash_next_nvfp4.ninfer.part-0002",
      "qwen3_8_flash_next_nvfp4.ninfer.part-0003",
    ],
    // Plain decode/SSD n-grams match the verified setup. The 131K capacity
    // also passed a 125,028-token prompt on the local RTX 5090 (2026-09-28).
    speculativeMode: "none",
    draftTokens: 0,
    lmHeadDraft: false,
    maxContextTokens: LOCAL_MAIN_CONTEXT_TOKENS,
    kvCapacityTokens: "auto",
    modelContextTokens: 262_144,
    maxConcurrency: 1,
    kvDtype: "fp8",
    // Do not let auto placement map the ~51B n-gram table into the RAM budget
    // needed by pinned experts. The table remains in the split artifact on SSD.
    extraArgs: ["--ngram-residency", "stream", "--host-cache-mib", "5120", "--expert-cache", "auto"],
    // Keep the primary coding/agent profile text-optimized. Enabling Vision
    // reserves fixed GPU allocations and reduces the automatic expert cache.
    vision: false,
    // The split 126.9 GB artifact legitimately takes longer than the older
    // NInfer checkpoints to map, pin, and stage on a cold WSL start.
    readinessTimeoutMs: 900_000,
  },
] satisfies readonly NInferModelProfile[];
