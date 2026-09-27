import type { ExecutionIntentPriority, ExecutionIntentSource } from "./intents.js";

const ABSOLUTE_MAX_INTENT_TTL_MS = 5 * 60_000;
const ABSOLUTE_MAX_MODEL_IDLE_TTL_MS = 10 * 60_000;

/** Coarse resource signal used by residency decisions. Unknown telemetry is
 * intentionally treated as normal so a missing monitor never blocks work. */
export type ResourcePressure = "normal" | "elevated" | "critical";

/**
 * Central execution-residency policy.
 *
 * The policy describes semantic rules, not engine behavior. Desktop, host,
 * scheduler, and lifecycle code all consume this contract so a rule does not
 * acquire a second, subtly different timeout in another layer.
 */
export interface ExecutionResidencyPolicy {
  readonly intents: {
    readonly defaultTtlMs: number;
    readonly mediaTtlMs: number;
    readonly minTtlMs: number;
    readonly maxTtlMs: number;
    readonly reservationMinTtlMs: number;
  };
  readonly lifecycle: {
    readonly maxModelIdleTtlMs: number;
    readonly successfulLocalMediaResidencyMs: number;
  };
  readonly pressure: {
    /** Free local VRAM at or below this level is elevated pressure. */
    readonly warningFreeVramMiB: number;
    /** Free local VRAM at or below this level is critical pressure. */
    readonly criticalFreeVramMiB: number;
    /** Media residency multiplier while pressure is elevated. */
    readonly warningMediaResidencyMultiplier: number;
    /** Whether speculative/background warmups may be cancelled at critical pressure. */
    readonly cancelBackgroundPrewarming: boolean;
  };
  readonly startup: {
    readonly routeId: string;
    readonly intentType: "chat.generate";
    readonly source: ExecutionIntentSource;
    readonly priority: ExecutionIntentPriority;
  };
  readonly speculativeChat: {
    readonly intentType: "chat.generate";
    readonly source: ExecutionIntentSource;
    readonly priority: ExecutionIntentPriority;
  };
  readonly mediaCommand: {
    readonly intentType: "media.generate";
    readonly source: ExecutionIntentSource;
    readonly priority: ExecutionIntentPriority;
  };
}

export interface ExecutionResidencyPolicyOverrides {
  intents?: Partial<ExecutionResidencyPolicy["intents"]>;
  lifecycle?: Partial<ExecutionResidencyPolicy["lifecycle"]>;
  pressure?: Partial<ExecutionResidencyPolicy["pressure"]>;
  startup?: Partial<ExecutionResidencyPolicy["startup"]>;
  speculativeChat?: Partial<ExecutionResidencyPolicy["speculativeChat"]>;
  mediaCommand?: Partial<ExecutionResidencyPolicy["mediaCommand"]>;
}

export interface IntentResidencyRule {
  readonly source: ExecutionIntentSource;
  readonly priority: ExecutionIntentPriority;
  readonly ttlMs: number;
}

export type MediaGenerationOutcome = "completed" | "failed" | "cancelled";
export type MediaResidencyAction =
  | { readonly type: "retain"; readonly durationMs: number }
  | { readonly type: "restore-pinned" }
  | { readonly type: "none" };

export const DEFAULT_EXECUTION_RESIDENCY_POLICY: ExecutionResidencyPolicy = {
  intents: {
    defaultTtlMs: 45_000,
    mediaTtlMs: 120_000,
    minTtlMs: 5_000,
    maxTtlMs: 5 * 60_000,
    reservationMinTtlMs: 1_000,
  },
  lifecycle: {
    maxModelIdleTtlMs: 10 * 60_000,
    successfulLocalMediaResidencyMs: 5 * 60_000,
  },
  pressure: {
    // Keep ordinary model headroom in the normal band; pressure adaptation is
    // reserved for the final ~2 GiB/512 MiB of free VRAM by default.
    warningFreeVramMiB: 2 * 1024,
    criticalFreeVramMiB: 512,
    warningMediaResidencyMultiplier: 0.5,
    cancelBackgroundPrewarming: true,
  },
  startup: {
    routeId: "default",
    intentType: "chat.generate",
    source: "system",
    priority: "background",
  },
  speculativeChat: {
    intentType: "chat.generate",
    source: "composer",
    priority: "background",
  },
  mediaCommand: {
    intentType: "media.generate",
    source: "composer",
    priority: "committed",
  },
};

/** Merge and normalize host overrides once, then pass the resulting policy to
 * every layer that participates in intent preparation or residency. */
export function resolveExecutionResidencyPolicy(
  overrides: ExecutionResidencyPolicyOverrides | undefined = undefined,
): ExecutionResidencyPolicy {
  const intents = { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.intents, ...(overrides?.intents ?? {}) };
  const minTtlMs = boundedMilliseconds(intents.minTtlMs, 5_000, ABSOLUTE_MAX_INTENT_TTL_MS);
  const maxTtlMs = Math.max(minTtlMs, boundedMilliseconds(intents.maxTtlMs, minTtlMs, ABSOLUTE_MAX_INTENT_TTL_MS));
  const lifecycle = { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.lifecycle, ...(overrides?.lifecycle ?? {}) };
  const pressure = { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.pressure, ...(overrides?.pressure ?? {}) };
  const criticalFreeVramMiB = boundedNumber(pressure.criticalFreeVramMiB, 0, Number.MAX_SAFE_INTEGER);
  const warningFreeVramMiB = Math.max(
    criticalFreeVramMiB,
    boundedNumber(pressure.warningFreeVramMiB, criticalFreeVramMiB, Number.MAX_SAFE_INTEGER),
  );
  return {
    intents: {
      defaultTtlMs: boundedMilliseconds(intents.defaultTtlMs, minTtlMs, maxTtlMs),
      mediaTtlMs: boundedMilliseconds(intents.mediaTtlMs, minTtlMs, maxTtlMs),
      minTtlMs,
      maxTtlMs,
      reservationMinTtlMs: boundedMilliseconds(intents.reservationMinTtlMs, 1_000, maxTtlMs),
    },
    lifecycle: {
      maxModelIdleTtlMs: boundedMilliseconds(lifecycle.maxModelIdleTtlMs, 0, ABSOLUTE_MAX_MODEL_IDLE_TTL_MS),
      successfulLocalMediaResidencyMs: boundedMilliseconds(lifecycle.successfulLocalMediaResidencyMs, 0, ABSOLUTE_MAX_MODEL_IDLE_TTL_MS),
    },
    pressure: {
      warningFreeVramMiB,
      criticalFreeVramMiB,
      warningMediaResidencyMultiplier: boundedNumber(pressure.warningMediaResidencyMultiplier, 0, 1),
      cancelBackgroundPrewarming: pressure.cancelBackgroundPrewarming !== false,
    },
    startup: { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.startup, ...(overrides?.startup ?? {}) },
    speculativeChat: { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.speculativeChat, ...(overrides?.speculativeChat ?? {}) },
    mediaCommand: { ...DEFAULT_EXECUTION_RESIDENCY_POLICY.mediaCommand, ...(overrides?.mediaCommand ?? {}) },
  };
}

/** Resolve the declaration defaults for one semantic intent type. */
export function intentResidencyRule(policy: ExecutionResidencyPolicy, type: string): IntentResidencyRule {
  if (type === policy.mediaCommand.intentType) {
    return { source: policy.mediaCommand.source, priority: policy.mediaCommand.priority, ttlMs: policy.intents.mediaTtlMs };
  }
  if (type === policy.speculativeChat.intentType) {
    return { source: policy.speculativeChat.source, priority: policy.speculativeChat.priority, ttlMs: policy.intents.defaultTtlMs };
  }
  return { source: "composer", priority: "foreground", ttlMs: policy.intents.defaultTtlMs };
}

/** Resolve the lifecycle action after a media job reaches a terminal state. */
export function mediaGenerationResidencyAction(
  policy: ExecutionResidencyPolicy,
  outcome: MediaGenerationOutcome,
  local: boolean,
  pressure: ResourcePressure = "normal",
): MediaResidencyAction {
  if (!local) return { type: "none" };
  if (outcome === "completed") {
    const base = policy.lifecycle.successfulLocalMediaResidencyMs;
    const durationMs = pressure === "critical"
      ? 0
      : pressure === "elevated"
        ? Math.floor(base * policy.pressure.warningMediaResidencyMultiplier)
        : base;
    return { type: "retain", durationMs };
  }
  return { type: "restore-pinned" };
}

/** Map free VRAM telemetry to the policy's coarse pressure signal. */
export function classifyResidencyPressure(
  policy: ExecutionResidencyPolicy,
  freeVramMiB: number | undefined,
): ResourcePressure {
  if (freeVramMiB === undefined || !Number.isFinite(freeVramMiB)) return "normal";
  if (freeVramMiB <= policy.pressure.criticalFreeVramMiB) return "critical";
  if (freeVramMiB <= policy.pressure.warningFreeVramMiB) return "elevated";
  return "normal";
}

function boundedMilliseconds(value: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || Number.isNaN(value) || value === Number.NEGATIVE_INFINITY) return minimum;
  if (value === Number.POSITIVE_INFINITY) return maximum;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function boundedNumber(value: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || Number.isNaN(value) || value === Number.NEGATIVE_INFINITY) return minimum;
  if (value === Number.POSITIVE_INFINITY) return maximum;
  return Math.min(maximum, Math.max(minimum, value));
}
