import type { RecipeSpeculativeDecoding } from "@fitz/protocol";

export type RecipeModality = "text" | "image" | "video" | "audio";

interface MediaLimits {
  maxDurationSeconds?: number;
  maxFps?: number;
  maxResolution?: string;
  maxRefs?: number;
  maxFrames?: number;
}

export interface RecipeMetadataOptions {
  /** Inference/provider engine, rendered before every other metadata tag. */
  engine?: string;
  modelId: string;
  speculativeDecoding?: RecipeSpeculativeDecoding;
  contextTokens?: number;
  showConcurrency?: boolean;
  capabilities?: {
    chatCompletions?: boolean;
    maxConcurrentGenerations?: number;
    modalities?: {
      output?: unknown[];
      limits?: MediaLimits;
    };
  };
}

/**
 * Builds the shared metadata row used by Playbooks and Connections. Text
 * recipes expose their context window; media recipes expose modalities and
 * generation limits instead, so meaningless values such as `1 ctx` never
 * leak into the UI.
 */
export function recipeMetadata(options: RecipeMetadataOptions): HTMLElement[] {
  const labels = [
    ...(options.engine ? [label(engineDisplayName(options.engine), "recipe-engine-label")] : []),
    label(options.modelId),
  ];
  if (options.speculativeDecoding) {
    labels.push(options.speculativeDecoding.strategy === "draft-mtp"
      ? label(`Native MTP · ${options.speculativeDecoding.maxDraftTokens}`, "recipe-speculative-label", "Uses prediction heads built into the target model")
      : label(`Drafter: ${options.speculativeDecoding.drafter.modelId}`, "recipe-speculative-label", "Auxiliary drafter attached to this target recipe"));
  }
  const modalities = outputModalities(options.capabilities);
  for (const modality of modalities) {
    labels.push(label(capitalize(modality), `media-modality-badge media-${modality}`, `Generates ${modality}`));
  }
  if (modalities.includes("text") && Number.isFinite(options.contextTokens) && Number(options.contextTokens) > 0) {
    labels.push(label(`${formatTokenCount(Number(options.contextTokens))} ctx`, "recipe-context-label"));
  }
  if (modalities.includes("text") && options.showConcurrency !== false) {
    const concurrency = Math.max(1, Math.floor(Number(options.capabilities?.maxConcurrentGenerations ?? 1)));
    labels.push(label(concurrency === 1 ? "Sequential" : `${concurrency} concurrent`, "recipe-concurrency-label", concurrency === 1 ? "Runs one generation at a time" : `Runs up to ${concurrency} generations concurrently`));
  }
  if (!modalities.includes("text")) {
    for (const badge of mediaLimitBadges(options.capabilities?.modalities?.limits)) labels.push(label(badge, "media-limit-badge"));
  }
  return labels;
}

export function engineDisplayName(value: string): string {
  const normalized = value.trim().toLowerCase();
  const known: Record<string, string> = {
    ninfer: "NInfer",
    vllm: "vLLM",
    crit: "crit",
    comfyui: "ComfyUI",
    "llama.cpp": "llama.cpp",
    "openai-compatible": "OpenAI-compatible",
    "openai-media": "OpenAI media",
    fal: "Fal",
    replicate: "Replicate",
  };
  return known[normalized] ?? value.trim();
}

export function outputModalities(capabilities: RecipeMetadataOptions["capabilities"]): RecipeModality[] {
  if (capabilities?.chatCompletions !== false) return ["text"];
  const values = capabilities.modalities?.output ?? [];
  return [...new Set(values.filter((value): value is Exclude<RecipeModality, "text"> => value === "image" || value === "video" || value === "audio"))];
}

export function formatTokenCount(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value));
}

function mediaLimitBadges(limits: MediaLimits | undefined): string[] {
  if (!limits) return [];
  const badges: string[] = [];
  if (typeof limits.maxDurationSeconds === "number") badges.push(`≤${limits.maxDurationSeconds}s`);
  if (typeof limits.maxFps === "number") badges.push(`≤${limits.maxFps}fps`);
  if (typeof limits.maxResolution === "string") badges.push(`≤${limits.maxResolution}`);
  if (typeof limits.maxRefs === "number") badges.push(`≤${limits.maxRefs} refs`);
  if (typeof limits.maxFrames === "number") badges.push(`≤${limits.maxFrames} frames`);
  return badges;
}

function label(text: string, extraClass = "", title?: string): HTMLElement {
  const value = document.createElement("span");
  value.className = `recipe-card-label${extraClass ? ` ${extraClass}` : ""}`;
  value.textContent = text;
  if (title) value.title = title;
  return value;
}

function capitalize(value: string): string {
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}
