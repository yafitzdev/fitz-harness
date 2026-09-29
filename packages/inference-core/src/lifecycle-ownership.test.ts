import { describe, expect, it, vi } from "vitest";
import type { Recipe, LaunchSpec, InferenceRequest } from "@fitz/protocol";
import { EngineAdapterRegistry } from "./adapter.js";
import { LifecycleManager } from "./lifecycle-manager.js";
import { ResourceGovernor } from "./resources.js";
import { InferenceScheduler } from "./scheduler.js";
import { RouteResolver } from "./route-resolver.js";
import { FakeEngineAdapter, type FakeInstanceHandle } from "./testing.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}
function recipe(id: string): Recipe {
  return { id, modelId: id, displayName: id, playbookId: "fake", adapter: "fake", contextTokens: 32000,
    capabilities: { chatCompletions: true, streaming: true, toolCalls: false, responseFormat: false, minP: false, maxConcurrentGenerations: 3 },
    lifecycle: { loadPolicy: "onDemand", evictionPolicy: "manual", idleTtlSeconds: 60, minimumResidencySeconds: 0 }, configuration: {} };
}
function fixture(adapter: FakeEngineAdapter) {
  const resources = new ResourceGovernor({ snapshot: async () => ({ capturedAt: new Date().toISOString(), totalRamMiB: 64000, freeRamMiB: 48000, totalVramMiB: 32000, freeVramMiB: 28000, gpuTelemetryAvailable: true }) });
  const lifecycle = new LifecycleManager({ adapters: new EngineAdapterRegistry([adapter]), resources });
  const recipes = [recipe("a"), recipe("b"), recipe("c")];
  const routes = new RouteResolver(recipes.map((r) => ({ id: r.id, displayName: r.id, recipeId: r.id, enabled: true })), recipes);
  return { lifecycle, scheduler: new InferenceScheduler(routes, lifecycle, undefined, { gpuConcurrency: 3 }) };
}
async function collect(stream: AsyncIterable<unknown>) { for await (const _ of stream) { /* drain */ } }

describe("exclusive local lifecycle ownership", () => {
  it("blocks launch until the previous host's durable ownership is recovered", async () => {
    class Adapter extends FakeEngineAdapter {
      blocked = true;
      recoveries = 0;
      async recoverLocalResources() { this.recoveries++; return { stopped: !this.blocked, detail: "prior owner is still alive" }; }
    }
    const adapter = new Adapter();
    const { lifecycle } = fixture(adapter);
    await expect(lifecycle.warm(recipe("a"))).rejects.toThrow("prior owner is still alive");
    expect(adapter.starts).toHaveLength(0);
    adapter.blocked = false;
    await lifecycle.warm(recipe("a"));
    await lifecycle.warm(recipe("b"));
    expect(adapter.recoveries).toBe(2);
    await lifecycle.stop();
  });

  it("bounds a hung stop without clearing ownership or issuing concurrent stops", async () => {
    const release = gate();
    class Adapter extends FakeEngineAdapter {
      stopCalls = 0;
      override async stop(...args: Parameters<FakeEngineAdapter["stop"]>) { this.stopCalls++; await release.promise; return super.stop(...args); }
    }
    const adapter = new Adapter();
    const resources = fixture(adapter).lifecycle.resources;
    const lifecycle = new LifecycleManager({ adapters: new EngineAdapterRegistry([adapter]), resources, stopTimeoutMs: 5 });
    await lifecycle.warm(recipe("a"));
    await expect(lifecycle.warm(recipe("b"))).rejects.toThrow("ownership retained");
    await expect(lifecycle.warm(recipe("c"))).rejects.toThrow("ownership retained");
    expect(adapter.stopCalls).toBe(1);
    expect(adapter.starts).toHaveLength(1);
    expect(lifecycle.snapshot()).toMatchObject({ state: "FAILED", recipeId: "a" });
    release.open();
    await lifecycle.warm(recipe("c"));
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a", "c"]);
    await lifecycle.stop();
  });
  it("keeps the old owner throughout slow eviction and never starts a second model", async () => {
    const release = gate();
    class Adapter extends FakeEngineAdapter {
      override async stop(...args: Parameters<FakeEngineAdapter["stop"]>) { await release.promise; return super.stop(...args); }
      override async start(r: Recipe, spec: LaunchSpec, signal: AbortSignal) {
        expect(this.starts.filter((h) => !h.stopped)).toHaveLength(0);
        return super.start(r, spec, signal);
      }
    }
    const adapter = new Adapter();
    const { lifecycle } = fixture(adapter);
    await lifecycle.warm(recipe("a"));
    const next = lifecycle.warm(recipe("b"));
    await vi.waitFor(() => expect(lifecycle.snapshot()).toMatchObject({ state: "EVICTING", recipeId: "a" }));
    expect(adapter.starts).toHaveLength(1);
    release.open();
    await next;
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a", "b"]);
    const states = lifecycle.events.after(0).filter((e) => e.type === "instance.state.changed").map((e) => e.data.state);
    expect(states.slice(-6)).toEqual(["DRAINING", "EVICTING", "UNLOADED", "PREPARING", "LOADING", "READY"]);
    await lifecycle.stop();
  });

  it("retains a failed eviction owner across repeated requests until cleanup is verified", async () => {
    class Adapter extends FakeEngineAdapter {
      blocked = true;
      override async stop(...args: Parameters<FakeEngineAdapter["stop"]>) {
        return this.blocked ? { stopped: false, detail: "worker still alive" } : super.stop(...args);
      }
    }
    const adapter = new Adapter();
    const { lifecycle } = fixture(adapter);
    await lifecycle.warm(recipe("a"));
    const id = lifecycle.snapshot().id;
    for (const next of ["b", "c"]) {
      await expect(lifecycle.warm(recipe(next))).rejects.toThrow("worker still alive");
      expect(lifecycle.snapshot()).toMatchObject({ state: "FAILED", id, recipeId: "a" });
      expect(adapter.starts).toHaveLength(1);
    }
    adapter.blocked = false;
    await lifecycle.warm(recipe("c"));
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a", "c"]);
    await lifecycle.stop();
  });

  it("finishes eviction but never launches a target cancelled during that eviction", async () => {
    const release = gate();
    class Adapter extends FakeEngineAdapter {
      override async stop(...args: Parameters<FakeEngineAdapter["stop"]>) { await release.promise; return super.stop(...args); }
    }
    const adapter = new Adapter();
    const { lifecycle } = fixture(adapter);
    await lifecycle.warm(recipe("a"));
    const controller = new AbortController();
    const next = lifecycle.warm(recipe("b"), controller.signal);
    const rejected = expect(next).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(lifecycle.snapshot().state).toBe("EVICTING"));
    controller.abort();
    release.open();
    await rejected;
    expect(adapter.starts).toHaveLength(1);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
  });

  it("does not execute a cancelled warmup that was waiting for the admission lock", async () => {
    const ready = gate();
    class Adapter extends FakeEngineAdapter {
      override async waitUntilReady(h: FakeInstanceHandle, signal: AbortSignal) { await ready.promise; return super.waitUntilReady(h, signal); }
    }
    const adapter = new Adapter();
    const { lifecycle } = fixture(adapter);
    const first = lifecycle.warm(recipe("a"));
    const controller = new AbortController();
    const stale = lifecycle.warm(recipe("b"), controller.signal);
    const rejected = expect(stale).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    ready.open();
    await Promise.all([first, rejected]);
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a"]);
    await lifecycle.stop();
  });

  it("publishes reservations atomically with model readiness", async () => {
    const { lifecycle } = fixture(new FakeEngineAdapter());
    const [first, second] = await Promise.all([lifecycle.reserve(recipe("a")), lifecycle.reserve(recipe("b"))]);
    expect(first.recipeId).toBe("a");
    expect(second.recipeId).toBe("b");
    expect(lifecycle.hasReservation(first.id)).toBe(false);
    expect(lifecycle.hasReservation(second.id)).toBe(true);
    await lifecycle.stop();
  });

  it("preempts a conflicting speculative load and waits for its cleanup before the committed target", async () => {
    class LoadingAdapter extends FakeEngineAdapter {
      override async waitUntilReady(h: FakeInstanceHandle, signal: AbortSignal) {
        if (h.recipeId === "a") await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { name: "AbortError" })), { once: true });
        });
        return super.waitUntilReady(h, signal);
      }
    }
    const adapter = new LoadingAdapter();
    const { lifecycle, scheduler } = fixture(adapter);
    const background = scheduler.enqueueWarm("a");
    const rejected = expect(background.result).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(lifecycle.snapshot().state).toBe("LOADING"));
    const committed = scheduler.enqueueReservation("b", undefined, { context: { priority: "committed" } });
    await Promise.all([rejected, committed.result]);
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a", "b"]);
    expect(adapter.starts[0]!.stopped).toBe(true);
    expect(lifecycle.snapshot()).toMatchObject({ state: "READY", recipeId: "b" });
    await scheduler.shutdown();
  });

  it("does not let a speculative reservation displace a committed hold", async () => {
    const adapter = new FakeEngineAdapter();
    const { lifecycle, scheduler } = fixture(adapter);
    await scheduler.enqueueReservation("b", undefined, { context: { priority: "committed" } }).result;
    await expect(scheduler.enqueueReservation("a", undefined, { context: { priority: "background" } }).result).rejects.toMatchObject({ name: "AbortError" });
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["b"]);
    await scheduler.shutdown();
  });

  it("keeps competing model work queued even when the GPU lane has spare concurrency", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 10 });
    const { scheduler, lifecycle } = fixture(adapter);
    const request = { messages: [{ role: "user" as const, content: "hello" }] };
    const a = scheduler.enqueue("a", request);
    const b = scheduler.enqueue("b", request);
    expect(scheduler.snapshot().find((j) => j.id === b.requestId)?.status).toBe("queued");
    await Promise.all([collect(a), collect(b)]);
    expect(adapter.starts.map((h) => h.recipeId)).toEqual(["a", "b"]);
    await lifecycle.stop();
  });

  it("ignores lease release from an instance that was force-stopped and replaced", async () => {
    const releaseOld = gate();
    const releaseNew = gate();
    class Adapter extends FakeEngineAdapter {
      override async *streamChat(h: FakeInstanceHandle, _r: InferenceRequest, _s: AbortSignal) {
        await (h.recipeId === "a" ? releaseOld.promise : releaseNew.promise);
        yield { text: h.recipeId };
      }
    }
    const { lifecycle } = fixture(new Adapter());
    const request = { id: "r", routeId: "a", messages: [] };
    const old = collect(lifecycle.run(recipe("a"), request, new AbortController().signal));
    await vi.waitFor(() => expect(lifecycle.snapshot().activeLeases).toBe(1));
    await lifecycle.stop("forced", "force");
    const next = collect(lifecycle.run(recipe("b"), request, new AbortController().signal));
    await vi.waitFor(() => expect(lifecycle.snapshot()).toMatchObject({ state: "BUSY", recipeId: "b" }));
    releaseOld.open();
    await old;
    expect(lifecycle.snapshot()).toMatchObject({ state: "BUSY", recipeId: "b", activeLeases: 1 });
    releaseNew.open();
    await next;
    await lifecycle.stop();
  });
});
