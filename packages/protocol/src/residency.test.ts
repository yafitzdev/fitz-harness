import { describe, expect, it } from "vitest";
import { classifyResidencyPressure, DEFAULT_EXECUTION_RESIDENCY_POLICY, mediaGenerationResidencyAction, resolveExecutionResidencyPolicy } from "./residency.js";

describe("execution residency policy", () => {
  it("defines the shared startup, intent, and media residency rules", () => {
    expect(DEFAULT_EXECUTION_RESIDENCY_POLICY).toMatchObject({
      intents: { defaultTtlMs: 45_000, mediaTtlMs: 120_000, minTtlMs: 5_000, maxTtlMs: 300_000 },
      lifecycle: { maxModelIdleTtlMs: 600_000, successfulLocalMediaResidencyMs: 300_000 },
      pressure: { warningFreeVramMiB: 2048, criticalFreeVramMiB: 512, warningMediaResidencyMultiplier: 0.5, cancelBackgroundPrewarming: true },
      startup: { routeId: "default", intentType: "chat.generate", source: "system", priority: "background" },
      speculativeChat: { intentType: "chat.generate", source: "composer", priority: "background" },
      mediaCommand: { intentType: "media.generate", source: "composer", priority: "committed" },
    });
  });

  it("normalizes overrides without allowing unbounded reservations or residency", () => {
    const policy = resolveExecutionResidencyPolicy({
      intents: { minTtlMs: 1, maxTtlMs: Number.POSITIVE_INFINITY, mediaTtlMs: 900_000 },
      lifecycle: { maxModelIdleTtlMs: 900_000, successfulLocalMediaResidencyMs: 900_000 },
    });

    expect(policy.intents.minTtlMs).toBe(5_000);
    expect(policy.intents.maxTtlMs).toBe(300_000);
    expect(policy.intents.mediaTtlMs).toBe(300_000);
    expect(policy.lifecycle.maxModelIdleTtlMs).toBe(600_000);
    expect(policy.lifecycle.successfulLocalMediaResidencyMs).toBe(600_000);
  });

  it("centralizes terminal media outcomes", () => {
    expect(mediaGenerationResidencyAction(DEFAULT_EXECUTION_RESIDENCY_POLICY, "completed", true)).toEqual({ type: "retain", durationMs: 300_000 });
    expect(mediaGenerationResidencyAction(DEFAULT_EXECUTION_RESIDENCY_POLICY, "failed", true)).toEqual({ type: "restore-pinned" });
    expect(mediaGenerationResidencyAction(DEFAULT_EXECUTION_RESIDENCY_POLICY, "cancelled", false)).toEqual({ type: "none" });
    expect(mediaGenerationResidencyAction(DEFAULT_EXECUTION_RESIDENCY_POLICY, "completed", true, "elevated")).toEqual({ type: "retain", durationMs: 150_000 });
    expect(mediaGenerationResidencyAction(DEFAULT_EXECUTION_RESIDENCY_POLICY, "completed", true, "critical")).toEqual({ type: "retain", durationMs: 0 });
  });

  it("classifies pressure from free VRAM without blocking unknown telemetry", () => {
    expect(classifyResidencyPressure(DEFAULT_EXECUTION_RESIDENCY_POLICY, undefined)).toBe("normal");
    expect(classifyResidencyPressure(DEFAULT_EXECUTION_RESIDENCY_POLICY, 2_048)).toBe("elevated");
    expect(classifyResidencyPressure(DEFAULT_EXECUTION_RESIDENCY_POLICY, 256)).toBe("critical");
    expect(classifyResidencyPressure(DEFAULT_EXECUTION_RESIDENCY_POLICY, 8_192)).toBe("normal");
  });
});
