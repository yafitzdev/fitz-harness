import { FakeEngineAdapter, type FakeInstanceHandle } from "./testing.js";
import type { InferenceDelta, InferenceRequest, LaunchSpec, Recipe, Route } from "@fitz/protocol";
import { describe, expect, it } from "vitest";
import { EngineAdapterRegistry } from "./adapter.js";
import { ManualClock } from "./clock.js";
import { LifecycleEventBus } from "./event-bus.js";
import { LifecycleManager } from "./lifecycle-manager.js";
import { ResourceGovernor } from "./resources.js";
import { RouteResolver } from "./route-resolver.js";
import { InferenceScheduler } from "./scheduler.js";

describe("InferenceScheduler", () => {
  it("does not report loading or replay old load steps for a resident model", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("resident", 600);
    await lifecycle.warm(selected);
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "hello" }] }));
    const events = lifecycle.events.after(0).filter((event) => event.type === "request.startup.updated");
    expect(events.map((event) => event.data.phase)).toEqual(["prompt", "first-token"]);
    expect(events.every((event) => event.data.steps.length === 0 && !event.data.loadId)).toBe(true);
    expect(adapter.starts).toHaveLength(1);
    await lifecycle.stop();
  });
  it.each(["chat", "warm"])("reloads an externally stopped resident before %s", async (operation) => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("resident", 600);
    await lifecycle.warm(selected);
    // Simulate an external process exit while Fitz still records READY.
    adapter.starts[0]!.stopped = true;
    expect(lifecycle.snapshot().state).toBe("READY");
    if (operation === "warm") await lifecycle.warm(selected);
    else {
      const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);
      expect(await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "retry" }] }))).toContain("retry");
    }
    expect(adapter.starts).toHaveLength(2);
    expect(adapter.starts[1]!.stopped).toBe(false);
    expect(lifecycle.snapshot().state).toBe("READY");
    await lifecycle.stop();
  });

  it("does not publish a previous failed load trace for a new request using the same recipe", async () => {
    class RecoversAfterFailedWarmup extends FakeEngineAdapter {
      override async waitUntilReady(instance: FakeInstanceHandle, signal: AbortSignal) {
        if (this.starts.length <= 2) throw new Error("CUDA out of memory");
        return super.waitUntilReady(instance, signal);
      }
    }
    const adapter = new RecoversAfterFailedWarmup();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("same-recipe", 600);
    await expect(lifecycle.warm(selected)).rejects.toThrow("CUDA out of memory");
    expect(lifecycle.snapshot()).toMatchObject({ state: "FAILED", startupRecipeId: "same-recipe" });
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", "same-recipe")], [selected]), lifecycle);

    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "retry" }] }, undefined, { runId: "retry-run" }));
    const events = lifecycle.events.after(0).filter((event) => event.type === "request.startup.updated");
    expect(events[0]?.data).toEqual(expect.objectContaining({ phase: "engine", steps: [] }));
    expect(events.some((event) => event.data.steps.some((step) => step.status === "failed"))).toBe(false);
    expect(events.at(-1)?.data.phase).toBe("first-token");
  });

  it("reports request-correlated startup steps through the first token", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", "best")], [recipe("best", 600)]), lifecycle);
    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "hello" }] }, undefined, { runId: "startup-run" }));
    const events = lifecycle.events.after(0).filter((event) => event.type === "request.startup.updated");
    expect(events.map((event) => event.data.phase)).toEqual(["engine", "prompt", "first-token"]);
    expect(events.every((event) => event.data.runId === "startup-run")).toBe(true);
    expect(events.at(-1)?.data.steps.map((step) => step.id)).toEqual(["runtime", "release", "validation", "resources", "launch-0", "process-0", "weights-0", "capacity", "ready"]);
    expect(events.at(-1)?.data.steps.every((step) => step.status === "completed" || step.status === "skipped")).toBe(true);
  });
  it("loads once, reuses the instance, and evicts after TTL", async () => {
    const clock = new ManualClock(Date.UTC(2026, 6, 31));
    const adapter = new FakeEngineAdapter();
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(),
      adapters: new EngineAdapterRegistry([adapter]),
      events,
      clock,
    });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default-agent", "best")], [recipe("best", 5)]),
      lifecycle,
      events,
    );

    const first = await collect(
      scheduler.enqueue("default-agent", { messages: [{ role: "user", content: "one" }] }),
    );
    const second = await collect(
      scheduler.enqueue("default-agent", { messages: [{ role: "user", content: "two" }] }),
    );

    expect(first).toContain("one");
    expect(second).toContain("two");
    expect(adapter.starts).toHaveLength(1);
    expect(lifecycle.snapshot().state).toBe("READY");

    await clock.advanceBy(4_999);
    expect(lifecycle.snapshot().state).toBe("READY");
    await clock.advanceBy(1);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(adapter.stops).toHaveLength(1);
  });

  it("exposes bounded engine diagnostics without leaking the instance secret", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", "best")], [recipe("best", 60)]), lifecycle);
    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "diagnostics" }] }));
    const handle = adapter.starts[0]! as unknown as Record<string, unknown>;
    handle.apiKey = "secret-key";
    handle.logs = ["stdout: ready", "stderr: secret-key leaked"];
    expect(lifecycle.diagnostics()).toEqual({ logs: ["stdout: ready", "stderr: [REDACTED] leaked"] });
  });

  it("restarts a loaded recipe when its runtime configuration changes", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const initialRecipe = recipe("best", 600);
    const routes = new RouteResolver([route("default", "best")], [initialRecipe]);
    const scheduler = new InferenceScheduler(routes, lifecycle);

    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "before" }] }));
    routes.upsertRecipe({
      ...initialRecipe,
      contextTokens: 200_000,
      configuration: { args: ["--ctx-size", "{context}"] },
    });
    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "after" }] }));

    expect(adapter.starts).toHaveLength(2);
    expect(adapter.stops).toEqual([expect.objectContaining({ mode: "graceful" })]);
    expect(lifecycle.snapshot().state).toBe("READY");
  });

  it("retries a GPU OOM with the same recipe only after the failed process stops", async () => {
    class RecoveringAdapter extends FakeEngineAdapter {
      readonly launchRecipes: Recipe[] = [];
      override async start(selected: Recipe, spec: LaunchSpec, signal: AbortSignal): Promise<FakeInstanceHandle> {
        this.launchRecipes.push(selected);
        return super.start(selected, spec, signal);
      }
      override async waitUntilReady(instance: FakeInstanceHandle, signal: AbortSignal) {
        if (this.starts.length === 1) throw new Error("CUDA out of memory");
        expect(this.starts[0]?.stopped).toBe(true);
        return super.waitUntilReady(instance, signal);
      }
    }
    const adapter = new RecoveringAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selected = recipe("recoverable", 60);
    await lifecycle.warm(selected);
    expect(adapter.launchRecipes).toEqual([selected, selected]);
    expect(adapter.stops).toEqual([{ instanceId: adapter.starts[0]!.id, mode: "force" }]);
    expect(lifecycle.snapshot().state).toBe("READY");
  });

  it("stops after one unchanged retry when GPU OOM persists", async () => {
    class OomAdapter extends FakeEngineAdapter {
      override async waitUntilReady(): Promise<never> {
        throw new Error("torch.OutOfMemoryError: CUDA out of memory");
      }
    }
    const adapter = new OomAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });

    await expect(lifecycle.warm(recipe("too-large", 60))).rejects.toThrow("CUDA out of memory");
    expect(adapter.starts).toHaveLength(2);
    expect(adapter.starts.every((instance) => instance.stopped)).toBe(true);
    expect(lifecycle.snapshot().state).toBe("FAILED");
  });

  it("does not launch a different engine while the previous process still owns resources", async () => {
    class StubbornAdapter extends FakeEngineAdapter {
      refuseFirstStop = true;
      override async stop(...args: Parameters<FakeEngineAdapter["stop"]>) {
        if (this.refuseFirstStop) {
          this.refuseFirstStop = false;
          return { stopped: false };
        }
        return super.stop(...args);
      }
    }
    const adapter = new StubbornAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    await lifecycle.warm(recipe("first", 60));

    await expect(lifecycle.warm(recipe("second", 60))).rejects.toThrow("did not stop");
    expect(adapter.starts.map((instance) => instance.recipeId)).toEqual(["first"]);
    expect(adapter.starts[0]?.stopped).toBe(false);
    expect(lifecycle.snapshot()).toMatchObject({ state: "FAILED", recipeId: "first" });

    await lifecycle.warm(recipe("second", 60));
    expect(adapter.starts.map((instance) => instance.recipeId)).toEqual(["first", "second"]);
    expect(adapter.starts[0]?.stopped).toBe(true);
  });
  it("caps text model residency at ten idle minutes", async () => {
    const clock = new ManualClock(Date.UTC(2026, 6, 31));
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), clock });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "best")], [recipe("best", 3_600)]),
      lifecycle,
    );

    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "hello" }] }));
    await clock.advanceBy(599_999);
    expect(lifecycle.snapshot().state).toBe("READY");
    await clock.advanceBy(1);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(adapter.stops).toHaveLength(1);
  });

  it("shares a speculative warm-up load with the first generation", async () => {
    const adapter = new FakeEngineAdapter({ prepareDelayMs: 10, loadDelayMs: 10 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selectedRecipe = recipe("best", 600);
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", "best")], [selectedRecipe]), lifecycle);

    const warmup = lifecycle.warm(selectedRecipe);
    const output = collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "hello" }] }));
    await Promise.all([warmup, output]);

    expect(adapter.starts).toHaveLength(1);
    expect(adapter.preparations).toEqual(["best"]);
    expect(lifecycle.snapshot().state).toBe("READY");
  });

  it("reports optional adapter startup progress only during loading", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    class ProgressAdapter extends FakeEngineAdapter {
      startupProgress() { return { phase: "weights", completed: 3, total: 10 }; }
      override async waitUntilReady(instance: FakeInstanceHandle, signal: AbortSignal) {
        await gate;
        return super.waitUntilReady(instance, signal);
      }
    }
    const adapter = new ProgressAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const loading = lifecycle.warm(recipe("progress", 600));
    await waitFor(() => lifecycle.snapshot().state === "LOADING");
    expect(lifecycle.snapshot().startupProgress).toEqual({ phase: "weights", completed: 3, total: 10 });
    release();
    await loading;
    expect(lifecycle.snapshot().startupProgress).toBeUndefined();
  });

  it("prepares a recipe without starting its model and reuses that work on activation", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selectedRecipe = recipe("best", 600);

    await Promise.all([lifecycle.prepare(selectedRecipe), lifecycle.prepare(selectedRecipe)]);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(adapter.preparations).toEqual(["best"]);
    expect(adapter.starts).toHaveLength(0);

    await lifecycle.warm(selectedRecipe);
    expect(adapter.preparations).toEqual(["best"]);
    expect(adapter.starts).toHaveLength(1);
  });

  it("falls back to ordinary cold activation when optional preparation fails", async () => {
    const adapter = new FakeEngineAdapter({ failPrepare: true });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const selectedRecipe = recipe("best", 600);

    await expect(lifecycle.prepare(selectedRecipe)).rejects.toThrow("preparation failure");
    await lifecycle.warm(selectedRecipe);

    expect(adapter.starts).toHaveLength(1);
    expect(lifecycle.snapshot().state).toBe("READY");
  });

  it("serializes requests and switches recipes safely", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 1 });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(),
      adapters: new EngineAdapterRegistry([adapter]),
      events,
    });
    const routes = new RouteResolver(
      [route("best", "best"), route("fast", "fast")],
      [recipe("best", 60), recipe("fast", 60)],
    );
    const scheduler = new InferenceScheduler(routes, lifecycle, events);

    const best = scheduler.enqueue("best", { messages: [{ role: "user", content: "alpha" }] });
    const fast = scheduler.enqueue("fast", { messages: [{ role: "user", content: "beta" }] });
    const [bestText, fastText] = await Promise.all([collect(best), collect(fast)]);

    expect(bestText).toContain("alpha");
    expect(fastText).toContain("beta");
    expect(adapter.starts.map((instance) => instance.modelId)).toEqual(["best-model", "fast-model"]);
    expect(adapter.stops).toHaveLength(1);
    expect(events.after(0).some((event) => event.type === "queue.updated")).toBe(true);
  });

  it("runs one recipe concurrently up to its declared limit and switches only after the batch drains", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 20 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(
      new RouteResolver(
        [route("subagent", "batched"), route("default", "main")],
        [recipe("batched", 60, 4), recipe("main", 60)],
      ),
      lifecycle,
      undefined,
      { gpuConcurrency: 4 },
    );

    const first = scheduler.enqueue("subagent", { messages: [{ role: "user", content: "alpha" }] });
    const second = scheduler.enqueue("subagent", { messages: [{ role: "user", content: "beta" }] });
    await waitFor(() => lifecycle.snapshot().activeLeases === 2);
    expect(lifecycle.snapshot()).toMatchObject({ state: "BUSY", recipeId: "batched", activeLeases: 2 });
    expect(adapter.starts).toHaveLength(1);

    const main = scheduler.enqueue("default", { messages: [{ role: "user", content: "main" }] });
    const [firstText, secondText, mainText] = await Promise.all([collect(first), collect(second), collect(main)]);

    expect(firstText).toContain("alpha");
    expect(secondText).toContain("beta");
    expect(mainText).toContain("main");
    expect(adapter.starts.map((instance) => instance.modelId)).toEqual(["batched-model", "main-model"]);
    expect(adapter.stops).toHaveLength(1);
    expect(lifecycle.snapshot()).toMatchObject({ state: "READY", recipeId: "main", activeLeases: 0 });
  });

  it("round-robins queued GPU work across users without reordering either user", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 15 });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
      events,
    );
    const submit = (ownerUserId: string, content: string) => scheduler.enqueue(
      "default",
      { messages: [{ role: "user", content }] },
      undefined,
      { ownerUserId, label: content },
    );

    const a0 = submit("a", "a0");
    await waitFor(() => lifecycle.snapshot().state === "BUSY");
    const streams = [submit("a", "a1"), submit("a", "a2"), submit("b", "b1"), submit("b", "b2")];
    await Promise.all([collect(a0), ...streams.map(collect)]);

    const started = events.after(0)
      .filter((event) => event.type === "queue.updated" && event.data.status === "started")
      .map((event) => event.data.label);
    expect(started).toEqual(["a0", "b1", "a1", "b2", "a2"]);
  });

  it("prioritizes a committed reservation over a speculative warmup", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 15 });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
      events,
    );
    const blocker = scheduler.enqueue("default", { messages: [{ role: "user", content: "block" }] });
    await waitFor(() => lifecycle.snapshot().state === "BUSY");
    const speculative = scheduler.enqueueWarm("default", undefined, { priority: "background" });
    const committed = scheduler.enqueueReservation("default", undefined, { ttlMs: 10_000, context: { priority: "committed" } });
    await Promise.all([collect(blocker), speculative.result, committed.result]);

    const startedWarmups = events.after(0)
      .filter((event) => event.type === "queue.updated" && event.data.status === "started" && event.data.kind === "warm")
      .map((event) => event.data.requestId);
    expect(startedWarmups.slice(-2)).toEqual([committed.requestId, speculative.requestId]);
  });

  it("queues model activation behind active generation instead of bypassing the GPU slot", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 10, loadDelayMs: 5 });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver(
        [route("default", "default"), route("smart", "smart")],
        [recipe("default", 60), recipe("smart", 60)],
      ),
      lifecycle,
      events,
    );

    const chat = scheduler.enqueue("default", { messages: [{ role: "user", content: "first" }] });
    await waitFor(() => lifecycle.snapshot().state === "BUSY");
    const warm = scheduler.enqueueWarm("smart");
    const next = scheduler.enqueue("smart", { messages: [{ role: "user", content: "second" }] });
    const [, warmed, nextText] = await Promise.all([collect(chat), warm.result, collect(next)]);

    expect(warmed.recipeId).toBe("smart");
    expect(nextText).toContain("second");
    expect(events.after(0)
      .filter((event) => event.type === "queue.updated" && event.data.status === "started")
      .map((event) => event.data.kind)).toEqual(["chat", "warm", "chat"]);
  });

  it("replaces a superseded route warm-up and loads only the latest recipe", async () => {
    const adapter = new FakeEngineAdapter({ loadDelayMs: 50 });
    const events = new LifecycleEventBus();
    const routes = new RouteResolver(
      [route("default", "old")],
      [recipe("old", 60), recipe("selected", 60)],
    );
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(routes, lifecycle, events);

    const obsolete = scheduler.enqueueWarm("default");
    await waitFor(() => lifecycle.snapshot().recipeId === "old");
    routes.upsertRoute(route("default", "selected"));
    const selected = scheduler.enqueueWarm("default");

    await expect(obsolete.result).rejects.toMatchObject({ name: "AbortError" });
    await expect(selected.result).resolves.toMatchObject({ state: "READY", recipeId: "selected" });
    expect(adapter.starts.map((handle) => handle.recipeId)).toEqual(["selected"]);
  });

  it("coalesces duplicate warm-ups for the same route recipe", async () => {
    const adapter = new FakeEngineAdapter({ loadDelayMs: 20 });
    const routes = new RouteResolver([route("default", "default")], [recipe("default", 60)]);
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(routes, lifecycle);

    const first = scheduler.enqueueWarm("default");
    const duplicate = scheduler.enqueueWarm("default");

    expect(duplicate.requestId).toBe(first.requestId);
    await expect(Promise.all([first.result, duplicate.result])).resolves.toHaveLength(2);
    expect(adapter.starts).toHaveLength(1);
  });

  it("tests an exact recipe without assigning it to a consumer route", async () => {
    const adapter = new FakeEngineAdapter();
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "routed")], [recipe("routed", 60), recipe("unassigned", 60)]),
      lifecycle,
      events,
    );

    const output = await collect(scheduler.enqueueRecipe(
      "unassigned",
      { messages: [{ role: "user", content: "Say hi." }], maxTokens: 16 },
      undefined,
      { unloadAfterCompletion: true },
    ));

    expect(output).toContain("Say hi.");
    expect(adapter.starts.at(-1)?.modelId).toBe("unassigned-model");
    expect(adapter.stops).toEqual([expect.objectContaining({ mode: "graceful" })]);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(scheduler.routes.resolve("default").recipe.id).toBe("routed");
  });

  it("does not turn a successful recipe test into a failure when the pinned Default cannot re-warm", async () => {
    class RestoreFailingAdapter extends FakeEngineAdapter {
      override async start(selected: Recipe, spec: LaunchSpec, signal: AbortSignal): Promise<FakeInstanceHandle> {
        if (selected.id === "routed") throw new Error("Default restore is temporarily resource constrained");
        return super.start(selected, spec, signal);
      }
    }
    const adapter = new RestoreFailingAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const routed = recipe("routed", 60);
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", routed.id)], [routed, recipe("unassigned", 60)]),
      lifecycle,
    );
    lifecycle.pin(routed);

    await expect(collect(scheduler.enqueueRecipe(
      "unassigned",
      { messages: [{ role: "user", content: "Say hi." }], maxTokens: 16 },
      undefined,
      { unloadAfterCompletion: true },
    ))).resolves.toContain("Say hi.");
    expect(adapter.stops).toHaveLength(1);
    await waitFor(() => lifecycle.snapshot().state === "FAILED");
    expect(lifecycle.snapshot().state).toBe("FAILED");
  });

  it("cancels active and queued work without wedging the scheduler", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 30 });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
      events,
    );

    const active = scheduler.enqueue("default", { messages: [{ role: "user", content: "active" }] });
    const queued = scheduler.enqueue("default", { messages: [{ role: "user", content: "queued" }] });
    queued.cancel();
    await expect(collect(queued)).rejects.toMatchObject({ name: "AbortError" });
    await waitFor(() => lifecycle.snapshot().state === "BUSY");
    active.cancel();
    await expect(collect(active)).rejects.toMatchObject({ name: "AbortError" });

    expect(events.after(0).filter((event) => event.type === "queue.updated" && event.data.status === "cancelled")).toHaveLength(2);
    expect(scheduler.queueDepth).toBe(0);
    expect(lifecycle.snapshot()).toMatchObject({ state: "READY", activeLeases: 0 });
  });

  it("quiesces all work before unloading and remains reusable", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 5, responseFactory: () => "x".repeat(400) });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
    );
    const active = scheduler.enqueue("default", { messages: [{ role: "user", content: "active" }] });
    const queued = scheduler.enqueueWarm("default");
    const activeResult = collect(active).catch((error) => error);
    const queuedResult = queued.result.catch((error) => error);
    await waitFor(() => lifecycle.snapshot().state === "BUSY");

    await scheduler.quiesce("desktop-quit");

    await expect(activeResult).resolves.toMatchObject({ name: "AbortError" });
    await expect(queuedResult).resolves.toMatchObject({ name: "AbortError" });
    expect(scheduler.queueDepth).toBe(0);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(adapter.stops).toContainEqual(expect.objectContaining({ mode: "force" }));
    await expect(collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "after reopen" }] }))).resolves.toContain("x");
    expect(adapter.starts).toHaveLength(2);
  });

  it("releases the local runtime before a cancelled stream finishes draining", async () => {
    const adapter = new FakeEngineAdapter();
    let finishStream!: () => void;
    let streamStarted = false;
    adapter.streamChat = async function* (_instance, _request, signal) {
      await new Promise<void>((resolve) => { finishStream = resolve; streamStarted = true; });
      if (signal.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
      yield { text: "done" };
    };
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", "default")], [recipe("default", 60)]), lifecycle);
    const active = scheduler.enqueue("default", { messages: [{ role: "user", content: "active" }] });
    const result = collect(active).catch((error) => error);
    await waitFor(() => streamStarted);

    let released = false;
    const stopping = scheduler.quiesce("desktop-quit", async () => { released = true; });
    await waitFor(() => released);
    expect(adapter.stops).toHaveLength(0);
    finishStream();
    await stopping;
    await expect(result).resolves.toMatchObject({ name: "AbortError" });
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
  });

  it("applies finite backpressure and settles already-aborted submissions", async () => {
    const adapter = new FakeEngineAdapter({ tokenDelayMs: 30 });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
      undefined,
      { gpuQueueCapacity: 1 },
    );
    const active = scheduler.enqueue("default", { messages: [{ role: "user", content: "active" }] });
    const queued = scheduler.enqueue("default", { messages: [{ role: "user", content: "queued" }] });
    expect(() => scheduler.enqueue("default", { messages: [{ role: "user", content: "overflow" }] })).toThrowError(
      expect.objectContaining({ name: "InferenceAdmissionError", lane: "gpu", reason: "queue_capacity", retryable: true }),
    );
    const controller = new AbortController(); controller.abort();
    await expect(collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "aborted" }] }, controller.signal))).rejects.toMatchObject({ name: "AbortError" });
    active.cancel(); queued.cancel();
    await expect(collect(active)).rejects.toMatchObject({ name: "AbortError" });
    await expect(collect(queued)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("recovers from a generation failure by replacing the failed instance", async () => {
    const adapter = new FakeEngineAdapter({ failWhenPromptIncludes: "explode" });
    const events = new LifecycleEventBus();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), events });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "default")], [recipe("default", 60)]),
      lifecycle,
      events,
    );

    await expect(collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "explode" }] }))).rejects.toThrow("request failure");
    expect(lifecycle.snapshot().state).toBe("FAILED");
    await expect(collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "recover" }] }))).resolves.toContain("recover");
    expect(adapter.starts).toHaveLength(2);
    expect(adapter.stops).toEqual([expect.objectContaining({ mode: "force" })]);
    expect(lifecycle.snapshot().state).toBe("READY");
  });

  it("keeps a healthy instance resident after a rejected request", async () => {
    const clock = new ManualClock(Date.UTC(2026, 6, 31));
    const adapter = new FakeEngineAdapter({ rejectWhenPromptIncludes: "too large" });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), clock });
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "best")], [recipe("best", 600)]),
      lifecycle,
    );

    await expect(collect(scheduler.enqueue("default", {
      messages: [{ role: "user", content: "too large" }],
    }))).rejects.toMatchObject({ name: "InferenceRequestRejectedError", statusCode: 400 });
    expect(lifecycle.snapshot()).toMatchObject({ state: "READY", activeLeases: 0 });

    await expect(collect(scheduler.enqueue("default", {
      messages: [{ role: "user", content: "recover without reload" }],
    }))).resolves.toContain("recover without reload");
    expect(adapter.starts).toHaveLength(1);
    expect(adapter.stops).toHaveLength(0);

    await clock.advanceBy(600_000);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
    expect(adapter.stops).toHaveLength(1);
  });

  it("records one terminal usage fact with provider token telemetry", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const records: import("@fitz/protocol").RequestUsageRecord[] = [];
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("smart", "reasoner")], [recipe("reasoner", 60)]),
      lifecycle,
      undefined,
      { recordUsage: (record) => { records.push(record); } },
    );

    await collect(scheduler.enqueue("smart", { messages: [{ role: "user", content: "count these tokens" }] }, undefined, { ownerUserId: "user-1", ownerDeviceId: "device-1", sessionId: "session-1" }));
    await waitFor(() => records.length === 1);

    expect(records).toEqual([expect.objectContaining({
      kind: "chat", status: "completed", routeId: "smart", recipeId: "reasoner", modelId: "reasoner-model",
      ownerUserId: "user-1", ownerDeviceId: "device-1", sessionId: "session-1", executionLane: "gpu", promptTokens: expect.any(Number), completionTokens: expect.any(Number),
      metadata: expect.objectContaining({ responseDurationMs: expect.any(Number), outputDelivery: "streamed", observedOutputChunks: expect.any(Number) }),
    })]);
  });

  it("captures the normalized request, every adapter delta, and terminal error state", async () => {
    const adapter = new FakeEngineAdapter({ responseFactory: () => "captured" });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const records: import("@fitz/protocol").InferenceEvidenceRecord[] = [];
    const deltas: import("@fitz/protocol").InferenceEvidenceDelta[] = [];
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "best")], [recipe("best", 60)]),
      lifecycle,
      undefined,
      {
        recordEvidence: (record) => { records.push(record); },
        recordEvidenceDeltas: (batch) => { deltas.push(...batch); },
        evidenceDeltaFlushIntervalMs: 60_000,
      },
    );
    const stream = scheduler.enqueue("default", { messages: [{ role: "user", content: "capture me" }], temperature: 0.4 }, undefined, { sessionId: "session-evidence", runId: "run-evidence" });
    await collect(stream);
    await waitFor(() => records.some((record) => record.status === "completed"));
    const terminal = records.find((record) => record.status === "completed");
    expect(records.map((record) => record.status)).toEqual(expect.arrayContaining(["queued", "running", "completed"]));
    expect(terminal).toEqual(expect.objectContaining({ id: stream.requestId, sessionId: "session-evidence", runId: "run-evidence", routeId: "default", adapter: "fake" }));
    expect(terminal?.request).toEqual(expect.objectContaining({ messages: [{ role: "user", content: "capture me" }], temperature: 0.4 }));
    expect(terminal?.response).not.toHaveProperty("deltas");
    expect(deltas).toEqual(expect.arrayContaining([expect.objectContaining({ evidenceId: stream.requestId, sequence: 1, delta: expect.objectContaining({ text: "captured" }) })]));
    expect(terminal?.metadata).toEqual(expect.objectContaining({ recipeSnapshot: expect.objectContaining({ id: "best", adapter: "fake", modelId: "best-model" }) }));
    expect(terminal?.engine).toEqual(expect.objectContaining({ executionLane: "gpu", lifecycle: expect.objectContaining({ state: "READY" }), diagnostics: expect.any(Object) }));
  });

  it("records an already-aborted admission instead of losing the request", async () => {
    const adapter = new FakeEngineAdapter();
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const records: import("@fitz/protocol").InferenceEvidenceRecord[] = [];
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("default", "best")], [recipe("best", 60)]),
      lifecycle,
      undefined,
      { recordEvidence: (record) => { records.push(record); } },
    );
    const controller = new AbortController();
    controller.abort();
    const stream = scheduler.enqueue("default", { messages: [{ role: "user", content: "cancel before admission" }] }, controller.signal, { sessionId: "cancelled-session" });
    await expect(collect(stream)).rejects.toMatchObject({ name: "AbortError" });
    expect(records.map((record) => record.status)).toEqual(["queued", "cancelled"]);
    expect(records.at(-1)).toEqual(expect.objectContaining({ id: stream.requestId, sessionId: "cancelled-session" }));
  });

  it("persists a local token estimate and model-ready timing when usage is absent", async () => {
    class AtomicNoUsageAdapter extends FakeEngineAdapter {
      override async *streamChat(instance: FakeInstanceHandle, request: InferenceRequest, signal: AbortSignal): AsyncIterable<InferenceDelta> {
        let text = "";
        for await (const delta of super.streamChat(instance, request, signal)) text += delta.text;
        yield { text, finishReason: "stop" };
      }
    }
    const adapter = new AtomicNoUsageAdapter({ loadDelayMs: 5, responseFactory: () => "a".repeat(400) });
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const records: import("@fitz/protocol").RequestUsageRecord[] = [];
    const scheduler = new InferenceScheduler(
      new RouteResolver([route("fast", "atomic")], [recipe("atomic", 60)]),
      lifecycle,
      undefined,
      { recordUsage: (record) => { records.push(record); } },
    );

    await collect(scheduler.enqueue("fast", { messages: [{ role: "user", content: "answer atomically" }] }));
    await waitFor(() => records.length === 1);

    expect(records[0]?.completionTokens).toBeUndefined();
    expect(records[0]).toEqual(expect.objectContaining({
      metadata: expect.objectContaining({
        outputDelivery: "atomic",
        observedOutputChunks: 1,
        estimatedCompletionTokens: 100,
        responseDurationMs: expect.any(Number),
        modelLoadMs: expect.any(Number),
      }),
    }));
  });

  it("keeps a prepared reservation resident until adoption or release", async () => {
    const clock = new ManualClock(Date.UTC(2026, 6, 31));
    const adapter = new FakeEngineAdapter();
    const selected = recipe("reserved", 0);
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]), clock });

    const reservation = await lifecycle.reserve(selected, undefined, { ttlMs: 10_000 });
    await clock.advanceBy(9_999);
    expect(lifecycle.snapshot().state).toBe("READY");
    expect(lifecycle.hasReservation(reservation.id)).toBe(true);
    await clock.advanceBy(1);
    expect(lifecycle.snapshot().state).toBe("UNLOADED");
  });

  it("queues intent preparation through the same GPU lane as generation", async () => {
    const adapter = new FakeEngineAdapter();
    const selected = recipe("reserved", 60);
    const lifecycle = new LifecycleManager({ resources: testResources(), adapters: new EngineAdapterRegistry([adapter]) });
    const scheduler = new InferenceScheduler(new RouteResolver([route("default", selected.id)], [selected]), lifecycle);

    const reservation = await scheduler.enqueueReservation("default", undefined, { ttlMs: 20_000 }).result;
    expect(reservation.recipeId).toBe(selected.id);
    expect(adapter.starts).toHaveLength(1);
    await collect(scheduler.enqueue("default", { messages: [{ role: "user", content: "reuse" }] }, undefined, {}, reservation.id));
    expect(adapter.starts).toHaveLength(1);
  });
});

async function collect(stream: AsyncIterable<InferenceDelta>): Promise<string> {
  let text = "";
  for await (const delta of stream) text += delta.text;
  return text;
}

function route(id: string, recipeId: string): Route {
  return { id, displayName: id, recipeId, enabled: true };
}

function recipe(id: string, ttlSeconds: number, maxConcurrentGenerations = 1): Recipe {
  return {
    id,
    playbookId: "fake",
    displayName: id,
    adapter: "fake",
    modelId: `${id}-model`,
    contextTokens: 100_000,
    capabilities: {
      chatCompletions: true,
      streaming: true,
      toolCalls: false,
      responseFormat: false,
      minP: false,
      maxConcurrentGenerations,
    },
    lifecycle: {
      loadPolicy: "onDemand",
      evictionPolicy: "idle-ttl",
      idleTtlSeconds: ttlSeconds,
      minimumResidencySeconds: 0,
    },
    configuration: {},
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("Timed out waiting for test condition");
}

function testResources(): ResourceGovernor {
  return new ResourceGovernor({
    snapshot: async () => ({
      capturedAt: new Date(0).toISOString(),
      totalRamMiB: 64_000,
      freeRamMiB: 48_000,
      totalVramMiB: 32_000,
      usedVramMiB: 4_000,
      freeVramMiB: 28_000,
      gpuTemperatureC: 35,
      gpuTelemetryAvailable: true,
    }),
  });
}
