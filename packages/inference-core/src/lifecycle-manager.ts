import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  InferenceDelta,
  EngineStartupStep,
  InferenceRequest,
  InstanceSnapshot,
  InstanceState,
  MediaGenerationRequest,
  MediaJobEvent,
  Recipe,
  ResolvedAgentTopology,
  ExecutionResidencyPolicy,
  ExecutionResidencyPolicyOverrides,
  ResourcePressure,
} from "@fitz/protocol";
import { classifyResidencyPressure, resolveLocalAgentTopology, DEFAULT_EXECUTION_RESIDENCY_POLICY, resolveExecutionResidencyPolicy } from "@fitz/protocol";
import type { EngineAdapter, EngineInstanceHandle, MediaEngineAdapter, MediaJobHandle } from "./adapter.js";
import { EngineAdapterRegistry, InferenceRequestRejectedError, isMediaEngineAdapter } from "./adapter.js";
import type { Clock, ScheduledTask } from "./clock.js";
import { SystemClock } from "./clock.js";
import { LifecycleEventBus } from "./event-bus.js";
import { assertTransition } from "./state-machine.js";
import { ResourceGovernor, SystemResourceMonitor } from "./resources.js";
import { GpuThermalGuard, ThermalSafetyError } from "./thermal.js";
import { createAvailablePortAllocator } from "./port-allocator.js";

/** @deprecated Read the central policy from @fitz/protocol instead. */
export const DEFAULT_MEDIA_POST_GENERATION_RESIDENCY_MS = DEFAULT_EXECUTION_RESIDENCY_POLICY.lifecycle.successfulLocalMediaResidencyMs;

export interface LifecycleManagerOptions {
  adapters: EngineAdapterRegistry;
  events?: LifecycleEventBus;
  clock?: Clock;
  allocatePort?: () => number | Promise<number>;
  resources?: ResourceGovernor;
  thermalGuard?: GpuThermalGuard;
  /** Central semantic residency rules shared by host, scheduler, and lifecycle. */
  residencyPolicy?: ExecutionResidencyPolicyOverrides;
  /** Called after a media runtime is evicted by its residency timer. The host
   * uses this to enqueue the pinned Default through the normal scheduler. */
  onResidencyExpired?: (recipe: Recipe) => void | Promise<void>;
}

export interface LifecycleRunHooks {
  /** Fires after the model is ready and immediately before the adapter request. */
  onInferenceStarted?: () => void;
  /** Optional prepared-resource reservation to adopt before the request. */
  reservationId?: string;
}

/** A short-lived hold on a ready engine instance. Domain jobs adopt the hold
 * when they start; releasing it allows the normal recipe eviction policy to
 * resume. */
export interface LifecycleReservation {
  id: string;
  recipeId: string;
  expiresAt: string;
}

interface ReservationRecord {
  reservation: LifecycleReservation;
  recipe: Recipe;
  expiresAtMs: number;
  task: ScheduledTask;
}

export class LifecycleManager {
  #startupSteps: EngineStartupStep[] = [];
  #startupRecipeId: string | undefined;
  readonly events: LifecycleEventBus;
  readonly resources: ResourceGovernor;
  readonly thermalGuard: GpuThermalGuard;
  readonly adapters: EngineAdapterRegistry;
  readonly #clock: Clock;
  readonly #allocatePort: () => number | Promise<number>;
  readonly #residencyPolicy: ExecutionResidencyPolicy;
  readonly #onResidencyExpired: LifecycleManagerOptions["onResidencyExpired"];
  #state: InstanceState = "UNLOADED";
  #instanceId: string | undefined;
  #recipe: Recipe | undefined;
  #adapter: EngineAdapter | MediaEngineAdapter | undefined;
  #handle: EngineInstanceHandle | undefined;
  #startedAt: number | undefined;
  #lastActivityAt: number | undefined;
  #activeLeases = 0;
  #failureReason: string | undefined;
  #loadedSharedContextTokens: number | undefined;
  #pinnedRecipe: Recipe | undefined;
  #evictionTask: ScheduledTask | undefined;
  #postGenerationResidencyUntil = 0;
  #admissionTail: Promise<void> = Promise.resolve();
  readonly #leaseWaiters = new Set<() => void>();
  readonly #preparationTasks = new Map<string, { promise: Promise<void>; controller: AbortController }>();
  readonly #reservations = new Map<string, ReservationRecord>();

  constructor(options: LifecycleManagerOptions) {
    this.adapters = options.adapters;
    this.events = options.events ?? new LifecycleEventBus();
    this.#clock = options.clock ?? new SystemClock();
    this.#allocatePort = options.allocatePort ?? createAvailablePortAllocator();
    this.#residencyPolicy = resolveExecutionResidencyPolicy(options.residencyPolicy);
    this.#onResidencyExpired = options.onResidencyExpired;
    this.resources = options.resources ?? new ResourceGovernor(new SystemResourceMonitor());
    this.thermalGuard = options.thermalGuard ?? new GpuThermalGuard(this.resources.monitor);
  }

  /** Resolved rule set used by scheduler and host diagnostics. */
  get residencyPolicy(): ExecutionResidencyPolicy { return this.#residencyPolicy; }

  /** Read current pressure without making missing/failed telemetry fatal. */
  async resourcePressure(): Promise<ResourcePressure> {
    try {
      const snapshot = await this.resources.snapshot();
      return classifyResidencyPressure(this.#residencyPolicy, snapshot.freeVramMiB);
    } catch {
      return "normal";
    }
  }

  snapshot(): InstanceSnapshot {
    const startupProgress = (this.#state === "PREPARING" || this.#state === "LOADING") && this.#adapter && this.#handle
      ? this.#adapter.startupProgress?.(this.#handle)
      : undefined;
    return {
      state: this.#state,
      ...(this.#startupRecipeId ? { startupRecipeId: this.#startupRecipeId, startupSteps: this.#startupSteps.map((step) => ({ ...step })) } : {}),
      ...(startupProgress ? { startupProgress } : {}),
      activeLeases: this.#activeLeases,
      ...(this.#instanceId ? { id: this.#instanceId } : {}),
      ...(this.#recipe ? { recipeId: this.#recipe.id } : {}),
      ...(this.#startedAt !== undefined
        ? { startedAt: new Date(this.#startedAt).toISOString() }
        : {}),
      ...(this.#lastActivityAt !== undefined
        ? { lastActivityAt: new Date(this.#lastActivityAt).toISOString() }
        : {}),
      ...(this.#failureReason ? { failureReason: this.#failureReason } : {}),
      ...(this.#recipe && this.#adapter && !isMediaEngineAdapter(this.#adapter)
        ? { localAgentTopology: this.localAgentTopology(this.#recipe) }
        : {}),
    };
  }

  /** Engine-neutral, bounded diagnostics for the currently loaded instance.
   * Adapters that expose their standard in-memory log ring and child-process
   * handle are captured without the scheduler knowing an engine name. Secrets
   * such as the per-instance API key are removed before persistence. */
  diagnostics(): Record<string, unknown> {
    return collectInstanceDiagnostics(this.#handle);
  }

  /** Resolved local topology for UI, context preparation, and worker admission.
   * Loaded engine capacity wins; before load the recipe declaration provides a
   * stable preview of the topology that will be requested. */
  localAgentTopology(recipe: Recipe): ResolvedAgentTopology {
    const loadedCapacity = this.#recipe && sameRuntimeRecipe(this.#recipe, recipe)
      ? this.#loadedSharedContextTokens
      : undefined;
    return resolveLocalAgentTopology(recipe, loadedCapacity);
  }

  residencySnapshot(): Record<string, unknown> {
    const pinned = this.#pinnedRecipe;
    const active = this.#recipe;
    return {
      algorithm: "single-local-default-v1",
      policy: {
        startupDefault: "pinned",
        successfulLocalMediaResidencyMs: this.#residencyPolicy.lifecycle.successfulLocalMediaResidencyMs,
        rules: structuredClone(this.#residencyPolicy),
      },
      ...(pinned ? {
        pinned: {
          recipeId: pinned.id,
          modelId: pinned.modelId,
          adapter: pinned.adapter,
          state: active && sameRuntimeRecipe(active, pinned) ? this.#state.toLowerCase() : "displaced",
        },
      } : {}),
      ...(active ? { active: { recipeId: active.id, modelId: active.modelId, adapter: active.adapter, state: this.#state.toLowerCase() } } : {}),
    };
  }

  /** Declare the host-owned local Default. Pinning changes desired state only;
   * callers enqueue a normal GPU warm job so route changes remain instant. */
  pin(recipe: Recipe): void {
    const adapter = this.adapters.get(recipe.adapter);
    if (isMediaEngineAdapter(adapter) || (adapter.executionLocation?.(recipe) ?? "local") !== "local") {
      throw new TypeError("The Default route must use a local text engine");
    }
    this.#pinnedRecipe = structuredClone(recipe);
  }

  pinnedRecipe(): Recipe | undefined {
    return this.#pinnedRecipe ? structuredClone(this.#pinnedRecipe) : undefined;
  }

  async restorePinned(signal: AbortSignal = new AbortController().signal): Promise<InstanceSnapshot> {
    if (!this.#pinnedRecipe) {
      // A standalone lifecycle can run media without a host-owned Default.
      // Preserve the ordinary media eviction rule when a terminal failure or
      // cancellation asks for a restore that has nothing to restore to.
      if (this.#state === "READY" && this.#adapter && isMediaEngineAdapter(this.#adapter)) this.#scheduleEviction();
      return this.snapshot();
    }
    await this.#ensureReady(this.#pinnedRecipe, signal);
    return this.snapshot();
  }

  async *run(
    recipe: Recipe,
    request: InferenceRequest,
    signal: AbortSignal,
    hooks: LifecycleRunHooks = {},
  ): AsyncIterable<InferenceDelta> {
    if (hooks.reservationId) await this.adoptReservation(hooks.reservationId, recipe);
    const { adapter, handle } = await this.#acquireLease(recipe, signal);
    if (isMediaEngineAdapter(adapter)) {
      await this.#releaseLease(false, signal.aborted ? "generation-cancelled" : "generation-rejected");
      throw new Error(`Recipe ${recipe.id} uses a media engine adapter; runMedia is required`);
    }
    hooks.onInferenceStarted?.();
    let requestRejected = false;
    let generationFailed = false;
    try {
      for await (const delta of adapter.streamChat(handle, request, signal)) {
        this.#lastActivityAt = this.#clock.now();
        yield delta;
      }
    } catch (error) {
      requestRejected = error instanceof InferenceRequestRejectedError;
      generationFailed = !isAbortError(error) && !requestRejected;
      if (generationFailed) this.#failureReason = errorMessage(error);
      throw error;
    } finally {
      await this.#releaseLease(generationFailed, signal.aborted
        ? "generation-cancelled"
        : requestRejected ? "generation-rejected" : generationFailed ? "generation-failed" : "generation-completed");
    }
  }

  /** Job-oriented generation (submit/poll/cancel). A generation holds its lease
   *  until its terminal state; successful local media runtimes receive the
   *  post-generation residency rule through the scheduler. */
  async *runMedia(
    recipe: Recipe,
    request: MediaGenerationRequest,
    signal: AbortSignal,
    options: { reservationId?: string } = {},
  ): AsyncIterable<MediaJobEvent> {
    if (options.reservationId) await this.adoptReservation(options.reservationId, recipe);
    const lease = await this.#acquireLease(recipe, signal);
    const adapter = this.#mediaAdapter(recipe, lease.adapter);
    const handle = lease.handle;
    const thermal = this.thermalGuard.start((adapter.executionLocation?.(recipe) ?? "local") === "local");
    let job: MediaJobHandle | undefined;
    let generationFailed = false;
    try {
      await thermal.regulate();
      job = await adapter.submit(handle, request, signal);
      // The provider job id is the durable link for restart recovery: the host
      // coordinator persists it so a follow-up can cancel orphaned cloud jobs
      // after a crash (design doc §5.3 restart recovery, PR 4).
      yield { type: "started", providerJobId: job.id };
      for (;;) {
        await thermal.regulate();
        const poll = await adapter.poll(handle, job, signal);
        if (poll.status === "completed" && poll.result) {
          yield { type: "completed", result: poll.result };
          return;
        }
        if (poll.status === "failed") throw new Error(poll.error ?? "Media generation failed");
        if (poll.status === "cancelled") throw abortError();
        if (poll.progress !== undefined) yield { type: "progress", progress: poll.progress };
        await abortableDelay(adapter.defaultPollIntervalMs ?? 1_000, signal);
      }
    } catch (error) {
      const thermalFailure = error instanceof ThermalSafetyError;
      if ((isAbortError(error) || thermalFailure) && job) {
        try {
          await adapter.cancel(handle, job); // best-effort provider cancel
        } catch {
          // Preserve the original abort error; provider cancel is best-effort.
        }
      }
      if (!isAbortError(error)) {
        generationFailed = true;
        this.#failureReason = errorMessage(error);
        if (thermalFailure) await this.#unloadAfterThermalFailure(adapter, handle);
      }
      throw error;
    } finally {
      await thermal.close();
      await this.#releaseLease(generationFailed, signal.aborted
        ? "generation-cancelled"
        : generationFailed ? "media-generation-failed" : "generation-completed");
    }
  }

  async warm(recipe: Recipe, signal: AbortSignal = new AbortController().signal): Promise<InstanceSnapshot> {
    await this.#ensureReady(recipe, signal);
    this.#scheduleEviction();
    return this.snapshot();
  }

  /** Retain a completed local media runtime without changing the pinned
   * Default. The scheduler calls this only after a successful terminal media
   * event; failed and cancelled generations use the ordinary restore/eviction
   * path. Keeping the timer here makes residency a single lifecycle policy,
   * not another scheduler or engine-specific timer. */
  async retainAfterGeneration(
    recipe: Recipe,
    durationMs = this.#residencyPolicy.lifecycle.successfulLocalMediaResidencyMs,
  ): Promise<void> {
    await this.#withAdmissionLock(() => {
      if (
        !this.#adapter ||
        !isMediaEngineAdapter(this.#adapter) ||
        !sameRuntimeRecipe(this.#recipe, recipe) ||
        this.#state !== "READY"
      ) return;
      const duration = clampMediaResidency(
        durationMs,
        this.#residencyPolicy.lifecycle.maxModelIdleTtlMs,
        this.#residencyPolicy.lifecycle.successfulLocalMediaResidencyMs,
      );
      this.#postGenerationResidencyUntil = Math.max(
        this.#postGenerationResidencyUntil,
        this.#clock.now() + duration,
      );
      this.#cancelEviction();
      this.#scheduleEviction();
    });
  }

  /** Close the small release-to-terminal-decision race for scheduled media.
   * `runMedia` releases its lease before the scheduler can inspect the terminal
   * event; without this synchronous hold the media idle timer (which is zero
   * by default) could unload the engine while pressure telemetry is awaited. */
  suspendMediaEviction(recipe: Recipe): void {
    if (
      this.#adapter &&
      isMediaEngineAdapter(this.#adapter) &&
      sameRuntimeRecipe(this.#recipe, recipe) &&
      this.#state === "READY"
    ) this.#cancelEviction();
  }

  /** Load a recipe and hold it past its ordinary eviction policy until the
   * returned reservation is adopted, released, or expires. */
  async reserve(
    recipe: Recipe,
    signal: AbortSignal = new AbortController().signal,
    options: { ttlMs?: number } = {},
  ): Promise<LifecycleReservation> {
    await this.#ensureReady(recipe, signal);
    return this.#withAdmissionLock(() => {
      if (signal.aborted) throw abortError();
      if (!this.#recipe || !sameRuntimeRecipe(this.#recipe, recipe) || (this.#state !== "READY" && this.#state !== "BUSY")) {
        throw new Error(`Engine instance is not ready for reservation: ${recipe.id}`);
      }
      const ttlMs = clampReservationTtl(options.ttlMs, this.#residencyPolicy);
      this.#cancelEviction();
      const id = randomUUID();
      const expiresAtMs = this.#clock.now() + ttlMs;
      const reservation: LifecycleReservation = {
        id,
        recipeId: recipe.id,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
      const task = this.#clock.schedule(ttlMs, () => this.#expireReservation(id));
      this.#reservations.set(id, { reservation, recipe: structuredClone(recipe), expiresAtMs, task });
      return reservation;
    });
  }

  /** Consume a reservation immediately before a domain job acquires its normal
   * execution lease. A false result means it expired or was displaced; the
   * caller should continue with ordinary cold activation. */
  async adoptReservation(id: string, recipe: Recipe): Promise<boolean> {
    return this.#withAdmissionLock(() => {
      const record = this.#reservations.get(id);
      if (!record) return false;
      if (record.expiresAtMs <= this.#clock.now() || record.recipe.id !== recipe.id || !sameRuntimeRecipe(record.recipe, recipe)) {
        record.task.cancel();
        this.#reservations.delete(id);
        this.#scheduleEviction();
        return false;
      }
      record.task.cancel();
      this.#reservations.delete(id);
      this.#cancelEviction();
      return true;
    });
  }

  async releaseReservation(id: string): Promise<boolean> {
    return this.#withAdmissionLock(() => {
      const record = this.#reservations.get(id);
      if (!record) return false;
      record.task.cancel();
      this.#reservations.delete(id);
      this.#scheduleEviction();
      return true;
    });
  }

  hasReservation(id: string): boolean {
    const record = this.#reservations.get(id);
    return Boolean(record && record.expiresAtMs > this.#clock.now());
  }

  /** Whether a committed reservation currently protects a different recipe.
   * Speculative warmups must not switch the runtime out from under that hold. */
  hasReservationForOtherRecipe(recipeId: string): boolean {
    return [...this.#reservations.values()].some((record) => record.recipe.id !== recipeId && record.expiresAtMs > this.#clock.now());
  }

  async #acquireLease(recipe: Recipe, signal: AbortSignal): Promise<{ adapter: EngineAdapter | MediaEngineAdapter; handle: EngineInstanceHandle }> {
    for (;;) {
      let wait: Promise<void> | undefined;
      const lease = await this.#withAdmissionLock(async () => {
        if (signal.aborted) throw abortError();
        this.#cancelEviction();
        const sameRecipe = sameRuntimeRecipe(this.#recipe, recipe);
        if (this.#state === "READY" && sameRecipe) await this.#checkReadyInstance();
        if (this.#state === "BUSY") {
          if (!sameRecipe || this.#activeLeases >= recipe.capabilities.maxConcurrentGenerations) {
            wait = this.#waitForLeaseChange(signal);
            return undefined;
          }
        } else if (this.#state !== "READY" || !sameRecipe) {
          await this.#loadRecipe(recipe, signal);
        }
        if (!this.#adapter || !this.#handle || (this.#state !== "READY" && this.#state !== "BUSY")) {
          throw new Error("Engine instance is not ready");
        }
        const firstLease = this.#activeLeases === 0;
        this.#activeLeases += 1;
        if (firstLease) this.#transition("BUSY", isMediaEngineAdapter(this.#adapter) ? "media-generation-started" : "generation-started");
        return { adapter: this.#adapter, handle: this.#handle };
      });
      if (lease) return lease;
      await wait;
    }
  }

  async #releaseLease(failed: boolean, reason: string): Promise<void> {
    await this.#withAdmissionLock(async () => {
      this.#activeLeases = Math.max(0, this.#activeLeases - 1);
      this.#lastActivityAt = this.#clock.now();
      if (this.#activeLeases === 0) {
        if (this.#state === "BUSY") {
          if (failed) this.#transition("FAILED", reason);
          else {
            this.#failureReason = undefined;
            this.#transition("READY", reason);
            this.#scheduleEviction();
          }
        }
        this.#notifyLeaseWaiters();
      }
    });
  }

  async #withAdmissionLock<T>(operation: () => T | Promise<T>): Promise<T> {
    const predecessor = this.#admissionTail;
    let release!: () => void;
    const slot = new Promise<void>((resolve) => { release = resolve; });
    this.#admissionTail = predecessor.catch(() => undefined).then(() => slot);
    await predecessor.catch(() => undefined);
    try { return await operation(); }
    finally { release(); }
  }

  #waitForLeaseChange(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      const changed = () => { signal.removeEventListener("abort", aborted); this.#leaseWaiters.delete(changed); resolve(); };
      const aborted = () => { this.#leaseWaiters.delete(changed); reject(abortError()); };
      this.#leaseWaiters.add(changed);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }

  #notifyLeaseWaiters(): void {
    for (const notify of [...this.#leaseWaiters]) notify();
  }

  async prepare(recipe: Recipe, signal?: AbortSignal): Promise<void> {
    const key = preparationKey(recipe);
    const existing = this.#preparationTasks.get(key);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const task = this.#prepareRecipe(recipe, controller.signal);
    this.#preparationTasks.set(key, { promise: task, controller });
    try { await task; }
    catch (error) { this.#preparationTasks.delete(key); throw error; }
    finally { signal?.removeEventListener("abort", abort); }
  }

  async cancelPreparations(): Promise<void> {
    const tasks = [...this.#preparationTasks.values()];
    for (const task of tasks) task.controller.abort();
    await Promise.allSettled(tasks.map((task) => task.promise));
    this.#preparationTasks.clear();
  }

  async stop(reason = "manual-stop", mode: "graceful" | "force" = "graceful"): Promise<void> {
    await this.#withAdmissionLock(() => this.#stopUnlocked(reason, mode));
  }

  async #stopUnlocked(reason: string, mode: "graceful" | "force"): Promise<void> {
    this.#cancelEviction();
    this.#clearReservations();
    if (this.#state === "UNLOADED") return;
    if (this.#state === "BUSY" && mode !== "force") {
      throw new Error("Cannot stop a busy instance without force mode");
    }

    if (this.#state === "BUSY" || this.#state === "PREPARING" || this.#state === "LOADING") {
      this.#failureReason = `Forced stop: ${reason}`;
      this.#transition("FAILED", reason);
    }
    if (this.#state === "READY") this.#transition("DRAINING", reason);
    if (this.#state !== "EVICTING") {
      this.#transition("EVICTING", reason);
    }

    if (this.#adapter && this.#handle) {
      try {
        const report = await this.#adapter.stop(this.#handle, mode);
        if (!report.stopped) throw new Error("Engine process did not stop; cannot release its resources");
      } catch (error) {
        this.#failureReason = errorMessage(error);
        this.#transition("FAILED", "stop-failed");
        throw error;
      }
    }
    this.#clearInstance();
    this.#transition("UNLOADED", reason);
    this.#notifyLeaseWaiters();
  }

  /** Media recipes must resolve to a MediaEngineAdapter; used only by runMedia. */
  #mediaAdapter(recipe: Recipe, adapter = this.adapters.get(recipe.adapter)): MediaEngineAdapter {
    if (!isMediaEngineAdapter(adapter)) {
      throw new Error(`Recipe ${recipe.id} does not use a media engine adapter (${recipe.adapter})`);
    }
    return adapter;
  }

  async #ensureReady(recipe: Recipe, signal: AbortSignal): Promise<void> {
    for (;;) {
      let wait: Promise<void> | undefined;
      const ready = await this.#withAdmissionLock(async () => {
        this.#cancelEviction();
        if (this.#state === "READY" && sameRuntimeRecipe(this.#recipe, recipe)) await this.#checkReadyInstance();
        if ((this.#state === "READY" || this.#state === "BUSY") && sameRuntimeRecipe(this.#recipe, recipe)) return true;
        if (this.#state === "BUSY") {
          wait = this.#waitForLeaseChange(signal);
          return false;
        }
        await this.#loadRecipe(recipe, signal);
        return true;
      });
      if (ready) return;
      await wait;
    }
  }

  /** A runtime may be stopped outside Fitz (for example by WSL shutdown).
   * Check an idle resident before handing out a lease or accepting a warm hit.
   * Recovery happens before submitting any prompt, so no generation is replayed. */
  async #checkReadyInstance(): Promise<void> {
    if (!this.#adapter || !this.#handle) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const inspection = await Promise.race([
        this.#adapter.inspect(this.#handle),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Engine health check timed out")), 5_000);
        }),
      ]);
      if (inspection.healthy) return;
      this.#failureReason = inspection.detail ?? "Resident engine is no longer healthy";
    } catch (error) {
      this.#failureReason = errorMessage(error);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    this.#transition("FAILED", "resident-engine-unavailable");
  }

  async #loadRecipe(recipe: Recipe, signal: AbortSignal): Promise<void> {
    this.#startupRecipeId = recipe.id;
    this.#startupSteps = [
      ["runtime", "Preparing runtime"], ["release", "Releasing previous model memory"],
      ["validation", "Validating model configuration"], ["resources", "Checking available RAM and GPU memory"],
      ["launch-0", "Allocating engine endpoint"], ["process-0", "Starting engine process"],
      ["weights-0", "Loading model weights and initializing the engine"], ["capacity", "Checking model context capacity"], ["ready", "Model ready"],
    ].map(([id, label]) => ({ id: id!, label: label!, status: "pending" }));
    this.#startupStep("runtime", "Preparing runtime");
    await this.#cancelPreparationsExcept(recipe);
    try { await this.prepare(recipe); }
    catch {
      // Preparation is a latency optimization. A failed cache/runtime warm-up must
      // never prevent the adapter's normal cold activation path from running.
      const step = this.#startupSteps.find((step) => step.id === "runtime")!;
      step.status = "skipped";
      step.detail = "Optional preparation unavailable; continuing with cold startup";
    }
    if (this.#state !== "UNLOADED" && this.#state !== "FAILED") {
      this.#startupStep("release", "Releasing previous model memory");
      await this.#stopUnlocked("recipe-switch", "graceful");
    } else if (this.#state === "FAILED") {
      if (this.#adapter && this.#handle) {
        this.#startupStep("release", "Releasing previous model memory");
        const report = await this.#adapter.stop(this.#handle, "force");
        if (!report.stopped) throw new Error("Failed engine process did not stop before recipe switch");
      }
      this.#clearInstance();
    }
    const releaseStep = this.#startupSteps.find((step) => step.id === "release")!;
    if (releaseStep.status === "pending") { releaseStep.status = "skipped"; releaseStep.detail = "No previous model to release"; }

    this.#recipe = recipe;
    this.#adapter = this.adapters.get(recipe.adapter);
    this.#instanceId = randomUUID();
    this.#failureReason = undefined;
    this.#transition("PREPARING", "load-requested");

    try {
      this.#startupStep("validation", "Validating model configuration");
      const validation = await this.#adapter.validateRecipe(recipe);
      if (!validation.valid) throw new Error(validation.issues.map((issue) => issue.message).join("; "));
      this.#startupStep("resources", "Checking available RAM and GPU memory");
      const estimate = await this.#adapter.estimateResources(recipe);
      await this.resources.assertCanLoad(recipe, estimate);
      const adapter = this.#adapter;
      this.#transition("LOADING", "launching-engine");
      for (let attempt = 0; attempt < 2; attempt += 1) {
        this.#startupStep(`launch-${attempt}`, attempt ? "Retrying engine startup" : "Allocating engine endpoint");
        const allocation = { host: "127.0.0.1", port: await this.#allocatePort() };
        const spec = await adapter.buildLaunchSpec(recipe, allocation);
        try {
          this.#startupStep(`process-${attempt}`, "Starting engine process");
          this.#handle = await adapter.start(recipe, spec, signal);
          this.#startupStep(`weights-${attempt}`, "Loading model weights and initializing the engine");
          await adapter.waitUntilReady(this.#handle, signal);
          break;
        } catch (error) {
          const failedStep = this.#startupSteps.findLast((step) => step.status === "running");
          if (failedStep) { failedStep.status = "failed"; failedStep.detail = errorMessage(error); }
          if (this.#handle) {
            this.#startupStep(`cleanup-${attempt}`, "Releasing failed engine memory");
            const stopped = await adapter.stop(this.#handle, "force");
            if (!stopped.stopped) throw new Error("Failed engine process did not stop before startup retry", { cause: error });
            this.#handle = undefined;
          }
          if (signal.aborted || attempt > 0 || !isGpuOutOfMemory(error)) throw error;
          await abortableDelay(500, signal);
        }
      }
      if (!this.#handle) throw new Error("Engine startup completed without a process handle");
      this.#startupStep("capacity", "Checking model context capacity");
      const reportedCapacity = isMediaEngineAdapter(adapter)
        ? undefined
        : await adapter.contextCapacity?.(this.#handle, recipe);
      this.#loadedSharedContextTokens = Number.isSafeInteger(reportedCapacity) && Number(reportedCapacity) > 0
        ? reportedCapacity
        : recipe.contextTokens;
      this.#startedAt = this.#clock.now();
      this.#lastActivityAt = this.#startedAt;
      this.#transition("READY", "engine-ready");
      this.#startupStep("ready", "Model ready");
      this.#startupSteps.find((step) => step.id === "ready")!.status = "completed";
    } catch (error) {
      const step = this.#startupSteps.findLast((step) => step.status === "running");
      if (step) { step.status = "failed"; step.detail = errorMessage(error); }
      this.#failureReason = errorMessage(error);
      if (this.#handle) {
        try {
          const stopped = await this.#adapter.stop(this.#handle, "force");
          if (stopped.stopped) this.#handle = undefined;
        } catch {
          // Preserve the original startup error and retain the handle for a later stop.
        }
      }
      if (this.#state !== "FAILED") this.#transition("FAILED", "load-failed");
      throw error;
    }
  }

  #startupStep(id: string, label: string): void {
    const previous = this.#startupSteps.findLast((step) => step.status === "running");
    if (previous?.status === "running") previous.status = "completed";
    const existing = this.#startupSteps.find((step) => step.id === id);
    if (existing) existing.status = "running";
    else {
      const before = this.#startupSteps.findIndex((step) => step.id === "capacity");
      this.#startupSteps.splice(before < 0 ? this.#startupSteps.length : before, 0, { id, label, status: "running" });
    }
  }

  async #prepareRecipe(recipe: Recipe, signal: AbortSignal): Promise<void> {
    const adapter = this.adapters.get(recipe.adapter);
    const validation = await adapter.validateRecipe(recipe);
    if (!validation.valid) throw new Error(validation.issues.map((issue) => issue.message).join("; "));
    await adapter.prepare?.(recipe, signal);
  }

  async #cancelPreparationsExcept(recipe: Recipe): Promise<void> {
    const keep = preparationKey(recipe);
    const cancelled = [...this.#preparationTasks.entries()].filter(([key]) => key !== keep);
    for (const [, task] of cancelled) task.controller.abort();
    await Promise.allSettled(cancelled.map(([, task]) => task.promise));
    for (const [key] of cancelled) this.#preparationTasks.delete(key);
  }

  /** A thermal stop is different from an ordinary provider failure: leaving a
   *  local model resident after its safety guard fired keeps the failed engine
   *  and its VRAM allocation alive without an eviction timer. Only report the
   *  instance as unloaded after the adapter confirms that its process stopped;
   *  otherwise retain FAILED + the handle so a later force-stop can retry. */
  async #unloadAfterThermalFailure(
    adapter: MediaEngineAdapter,
    handle: EngineInstanceHandle,
  ): Promise<void> {
    await this.#withAdmissionLock(async () => {
      if (this.#state === "BUSY") this.#transition("FAILED", "media-generation-failed");
      try {
        const report = await adapter.stop(handle, "force");
        if (!report.stopped) return;
      } catch {
        return;
      }
      this.#clearInstance();
      this.#transition("UNLOADED", "thermal-safety-eviction");
      this.#notifyLeaseWaiters();
    });
  }

  #scheduleEviction(): void {
    const recipe = this.#recipe;
    if (!recipe || !this.#adapter || this.#state !== "READY") return;
    if (this.#reservations.size > 0) return;
    const policy = recipe.lifecycle.evictionPolicy;
    const media = isMediaEngineAdapter(this.#adapter);
    if (!media && this.#pinnedRecipe && sameRuntimeRecipe(recipe, this.#pinnedRecipe)) return;
    if (!media && (policy === "never" || policy === "manual")) return;
    const idleDelay = media || policy === "immediate"
      ? 0
      : Math.min(recipe.lifecycle.idleTtlSeconds * 1_000, this.#residencyPolicy.lifecycle.maxModelIdleTtlMs);
    const postGenerationResidency = media
      ? Math.max(0, this.#postGenerationResidencyUntil - this.#clock.now())
      : 0;
    const residencyRemaining = Math.max(
      0,
      Math.min(recipe.lifecycle.minimumResidencySeconds * 1_000, this.#residencyPolicy.lifecycle.maxModelIdleTtlMs) -
        (this.#clock.now() - (this.#startedAt ?? this.#clock.now())),
    );
    this.#evictionTask = this.#clock.schedule(Math.max(idleDelay, residencyRemaining, postGenerationResidency), async () => {
      if (this.#activeLeases === 0 && this.#state === "READY") {
        try { await this.#withAdmissionLock(() => this.#stopUnlocked("idle-ttl-expired", "graceful")); }
        catch { return; /* The failed state retains the process handle for a later forced stop. */ }
        if (media && this.#pinnedRecipe) {
          try { await this.#onResidencyExpired?.(recipe); }
          catch { /* recovery is best effort; the next request can warm Default */ }
        }
      }
    });
  }

  #cancelEviction(): void {
    this.#evictionTask?.cancel();
    this.#evictionTask = undefined;
  }

  async #expireReservation(id: string): Promise<void> {
    await this.#withAdmissionLock(() => {
      const record = this.#reservations.get(id);
      if (!record || record.expiresAtMs > this.#clock.now()) return;
      this.#reservations.delete(id);
      this.#scheduleEviction();
    });
  }

  #clearReservations(): void {
    for (const record of this.#reservations.values()) record.task.cancel();
    this.#reservations.clear();
  }

  #transition(next: InstanceState, reason?: string): void {
    const previous = this.#state;
    assertTransition(previous, next);
    this.#state = next;
    this.events.instanceStateChanged({
      previousState: previous,
      state: next,
      ...(this.#instanceId ? { instanceId: this.#instanceId } : {}),
      ...(this.#recipe ? { recipeId: this.#recipe.id } : {}),
      ...(reason ? { reason } : {}),
    });
  }

  #clearInstance(): void {
    this.#handle = undefined;
    this.#adapter = undefined;
    this.#recipe = undefined;
    this.#instanceId = undefined;
    this.#loadedSharedContextTokens = undefined;
    this.#startedAt = undefined;
    this.#lastActivityAt = undefined;
    this.#activeLeases = 0;
    this.#failureReason = undefined;
    this.#postGenerationResidencyUntil = 0;
  }

}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function abortError(): Error {
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  return error;
}

function collectInstanceDiagnostics(handle: EngineInstanceHandle | undefined): Record<string, unknown> {
  if (!handle || typeof handle !== "object") return {};
  const value = handle as unknown as Record<string, unknown>;
  const secret = typeof value.apiKey === "string" && value.apiKey.length > 0 ? value.apiKey : undefined;
  const logs = Array.isArray(value.logs)
    ? value.logs.filter((line): line is string => typeof line === "string").slice(-500).map((line) => secret ? line.replaceAll(secret, "[REDACTED]") : line)
    : undefined;
  const process = value.process;
  const processRecord = process && typeof process === "object" ? process as Record<string, unknown> : undefined;
  const processState = processRecord ? {
    ...(typeof processRecord.pid === "number" ? { pid: processRecord.pid } : {}),
    ...(processRecord.exitCode === null || typeof processRecord.exitCode === "number" ? { exitCode: processRecord.exitCode } : {}),
    ...(processRecord.signalCode === null || typeof processRecord.signalCode === "string" ? { signalCode: processRecord.signalCode } : {}),
  } : undefined;
  const guestProcess = value.guestProcess;
  const guestRecord = guestProcess && typeof guestProcess === "object" ? guestProcess as Record<string, unknown> : undefined;
  const guestState = guestRecord ? {
    ...(typeof guestRecord.pid === "number" ? { pid: guestRecord.pid } : {}),
    ...(typeof guestRecord.distribution === "string" ? { distribution: guestRecord.distribution } : {}),
  } : undefined;
  return {
    ...(logs?.length ? { logs } : {}),
    ...(processState && Object.keys(processState).length ? { process: processState } : {}),
    ...(guestState && Object.keys(guestState).length ? { guestProcess: guestState } : {}),
  };
}

function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError();
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const handle = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    const abort = () => {
      clearTimeout(handle);
      reject(abortError());
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isGpuOutOfMemory(error: unknown): boolean {
  return /\b(?:CUDA|HIP|ROCm) out of memory\b|torch\.OutOfMemoryError|cudaErrorMemoryAllocation/i.test(errorMessage(error));
}

function preparationKey(recipe: Recipe): string {
  return runtimeRecipeKey(recipe);
}

function clampMediaResidency(value: number | undefined, maximum: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(0, Math.floor(value)), maximum);
}

function sameRuntimeRecipe(current: Recipe | undefined, requested: Recipe): boolean {
  return current !== undefined
    && current.id === requested.id
    && current.adapter === requested.adapter
    && current.modelId === requested.modelId
    && current.contextTokens === requested.contextTokens
    && isDeepStrictEqual(current.configuration, requested.configuration);
}

function runtimeRecipeKey(recipe: Recipe): string {
  return JSON.stringify({
    id: recipe.id,
    adapter: recipe.adapter,
    modelId: recipe.modelId,
    contextTokens: recipe.contextTokens,
    configuration: recipe.configuration,
  });
}

function clampReservationTtl(value: number | undefined, policy: ExecutionResidencyPolicy): number {
  if (value === undefined || !Number.isFinite(value)) return policy.intents.defaultTtlMs;
  return Math.min(policy.intents.maxTtlMs, Math.max(policy.intents.reservationMinTtlMs, Math.floor(value)));
}
