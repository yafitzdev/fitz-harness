import { describe, expect, it } from "vitest";
import type { Recipe, Route } from "@fitz/protocol";
import { FakeEngineAdapter } from "@fitz/inference-core/testing";
import { EngineAdapterRegistry, InferenceScheduler, LifecycleManager, ManualClock, RouteResolver, ResourceGovernor } from "@fitz/inference-core";
import { ExecutionIntentManager } from "./execution-intents.js";

describe("ExecutionIntentManager", () => {
  it("prepares a declared chat intent and adopts its reservation without a second load", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    await intents.declare({ id: "intent-1", type: "chat.generate", payload: { routeId: "default" } });
    await waitFor(() => intents.get("intent-1")?.status === "ready");
    const reservationId = await intents.adopt("intent-1", "default");
    expect(reservationId).toEqual(expect.any(String));

    const stream = scheduler.enqueue("default", { messages: [{ role: "user", content: "hello" }] }, undefined, { intentId: "intent-1" }, reservationId);
    let text = "";
    for await (const delta of stream) text += delta.text;
    expect(text).toContain("hello");
    expect(adapter.starts).toHaveLength(1);
    expect(intents.get("intent-1")).toEqual(expect.objectContaining({ status: "adopted" }));
  });

  it("lets a submitter adopt while preparation is still loading", async () => {
    const adapter = new FakeEngineAdapter({ loadDelayMs: 20 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    await intents.declare({ id: "intent-race", type: "chat.generate", payload: { routeId: "default" } });
    const reservationId = await intents.adopt("intent-race", "default");
    expect(reservationId).toEqual(expect.any(String));
    expect(lifecycle.hasReservation(reservationId!)).toBe(true);
  });

  it("is idempotent and does not pretend unsupported intent types are prepared", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    const first = await intents.declare({ id: "future-1", type: "browser.open", payload: { url: "https://example.com" } });
    const replay = await intents.declare({ id: "future-1", type: "browser.open", payload: { url: "https://example.com" } });
    expect(replay).toEqual(first);
    await waitFor(() => intents.get("future-1")?.status === "not_required");
    await expect(intents.declare({ id: "future-1", type: "browser.open", payload: { url: "https://other.example" } })).rejects.toThrow("already in use");
  });

  it("releases a pending reservation and makes cancellation observable", async () => {
    const clock = new ManualClock(0);
    const adapter = new FakeEngineAdapter({ loadDelayMs: 50 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), clock });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    await intents.declare({ id: "cancel-1", type: "chat.generate", payload: { routeId: "default" } });
    await intents.release("cancel-1");
    expect(intents.get("cancel-1")).toEqual(expect.objectContaining({ status: "cancelled" }));
  });

  it("reports a reservation as expired after its bounded lifetime", async () => {
    const clock = new ManualClock(0);
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), clock });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    await intents.declare({ id: "expires-1", type: "chat.generate", payload: { routeId: "default" }, ttlMs: 5_000 });
    await waitFor(() => intents.get("expires-1")?.status === "ready");
    await clock.advanceBy(5_000);
    expect(intents.get("expires-1")).toEqual(expect.objectContaining({ status: "expired" }));
  });

  it("does not let an older preparation corrupt an updated declaration", async () => {
    const adapter = new FakeEngineAdapter({ loadDelayMs: 20 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("best");
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    const intents = new ExecutionIntentManager({ scheduler, lifecycle, routes: scheduler.routes });

    await intents.declare({ id: "update-race", type: "chat.generate", payload: { routeId: "default" } });
    await intents.update("update-race", { type: "chat.generate", payload: { routeId: "default" } });
    await waitFor(() => intents.get("update-race")?.status === "ready");
    expect(intents.get("update-race")).toEqual(expect.objectContaining({ status: "ready" }));
  });
});

function route(id: string, recipeId: string): Route { return { id, displayName: id, recipeId, enabled: true }; }
function recipe(id: string): Recipe {
  return {
    id,
    playbookId: "fake",
    displayName: id,
    adapter: "fake",
    modelId: `${id}-model`,
    contextTokens: 32_000,
    capabilities: { chatCompletions: true, streaming: true, toolCalls: false, responseFormat: false, minP: false, maxConcurrentGenerations: 1 },
    lifecycle: { loadPolicy: "onDemand", evictionPolicy: "idle-ttl", idleTtlSeconds: 60, minimumResidencySeconds: 0 },
    configuration: {},
  };
}
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("Timed out waiting for intent");
}

function testResources(): ResourceGovernor {
  return new ResourceGovernor({ snapshot: async () => ({ capturedAt: new Date(0).toISOString(), totalRamMiB: 64000, freeRamMiB: 48000, totalVramMiB: 32000, usedVramMiB: 4000, freeVramMiB: 28000, gpuTelemetryAvailable: true }) });
}
