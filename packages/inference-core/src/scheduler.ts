import { randomUUID } from "node:crypto";
import { mediaGenerationResidencyAction } from "@fitz/protocol";
import type { ExecutionIntentPriority, InferenceDelta, InferenceEvidenceDelta, InferenceEvidenceRecord, InferenceLane, InferenceRequest, InstanceSnapshot, MediaGenerationRequest, MediaJobEvent, Recipe, RequestUsageRecord } from "@fitz/protocol";
import { AsyncChannel } from "./async-channel.js";
import { BoundedWorkLane, type WorkLaneStatus } from "./bounded-work-lane.js";
import { LifecycleEventBus } from "./event-bus.js";
import { LifecycleManager, type LifecycleReservation } from "./lifecycle-manager.js";
import { RemoteMediaExecutor } from "./remote-media-executor.js";
import { RemoteTextExecutor } from "./remote-text-executor.js";
import { RouteResolver } from "./route-resolver.js";
import { EvidenceDeltaBuffer } from "./evidence-delta-buffer.js";

export interface WorkContext {
  ownerUserId?: string;
  ownerDeviceId?: string;
  sessionId?: string;
  runId?: string;
  label?: string;
  /** Correlates a scheduled job with a first-class execution intent. */
  intentId?: string;
  /** Internal reservation token adopted by the first model request. */
  reservationId?: string;
  /** Scheduler priority inherited from an execution intent. */
  priority?: ExecutionIntentPriority;
}

interface JobBase {
  id: string;
  routeId: string;
  lane: InferenceLane;
  enqueuedAt: string;
  context: WorkContext;
  controller: AbortController;
  detachExternalAbort?: () => void;
}

interface LocalChatTelemetry {
  inferenceStarted?: Date;
  generatedText: string;
  outputChunks: number;
}

type QueueJob =
  | (JobBase & { kind: "chat"; recipeId?: string; unloadAfterCompletion?: boolean; reservationId?: string; request: InferenceRequest; output: AsyncChannel<InferenceDelta> })
  | (JobBase & { kind: "media"; recipeId?: string; reservationId?: string; mediaRequest: MediaGenerationRequest; output: AsyncChannel<MediaJobEvent> })
  | (JobBase & { kind: "warm"; recipeId: string; reservationTtlMs?: number; result: Deferred<InstanceSnapshot | LifecycleReservation> });

export interface ScheduledStream extends AsyncIterable<InferenceDelta> { requestId: string; cancel(): void }
export interface ScheduledMediaJob { jobId: string; lane: InferenceLane; events: AsyncIterable<MediaJobEvent>; cancel(): void }
export interface ScheduledWarmup { requestId: string; result: Promise<InstanceSnapshot>; cancel(): void }
export interface ScheduledReservation { requestId: string; result: Promise<LifecycleReservation>; cancel(): void }
export interface RecipeEnqueueOptions { unloadAfterCompletion?: boolean; context?: WorkContext; reservationId?: string }
export interface MediaEnqueueOptions { jobId: string; recipeId?: string; reservationId?: string; context?: WorkContext }
export interface ReservationEnqueueOptions { ttlMs?: number; context?: WorkContext }

export interface InferenceQueueItem {
  id: string;
  routeId: string;
  kind: QueueJob["kind"];
  lane: InferenceLane;
  status: "running" | "queued";
  position: number;
  enqueuedAt: string;
  context: WorkContext;
}

export interface InferenceSchedulerOptions {
  /** Consult the host's current intents before scheduling Default recovery. */
  onLocalRecoveryNeeded?: () => void | Promise<void>;
  /** Maximum local requests admitted concurrently. LifecycleManager still
   * enforces each active recipe's maxConcurrentGenerations and exclusive
   * recipe switching. */
  gpuConcurrency?: number;
  cloudConcurrency?: number;
  gpuQueueCapacity?: number;
  cloudQueueCapacity?: number;
  remoteMedia?: RemoteMediaExecutor;
  streamBufferItems?: number;
  streamBufferBytes?: number;
  /** Durable accounting sink. Failures in analytics must never fail inference. */
  recordUsage?: (record: RequestUsageRecord) => void | Promise<void>;
  /** Durable diagnostic sink. Unlike analytics, this receives the exact
   * normalized request and every normalized adapter delta. Failures are
   * fail-open so diagnostics can never break inference. */
  recordEvidence?: (record: InferenceEvidenceRecord) => void;
  /** Batched append-only sink for normalized deltas. It runs outside the
   * stream delivery stack and is flushed before terminal evidence is saved. */
  recordEvidenceDeltas?: (records: readonly InferenceEvidenceDelta[]) => void | Promise<void>;
  evidenceDeltaBatchSize?: number;
  evidenceDeltaFlushIntervalMs?: number;
}

export type InferenceAdmissionReason = "queue_capacity" | "scheduler_closed";

/** A request that could not enter a bounded execution lane. Callers can map
 * this stable machine contract to an immediate retryable HTTP response. */
export class InferenceAdmissionError extends Error {
  readonly retryable = true;

  constructor(readonly lane: InferenceLane, readonly reason: InferenceAdmissionReason) {
    super(reason === "queue_capacity"
      ? `The ${lane} inference queue is at capacity`
      : "Inference scheduler is shutting down");
    this.name = "InferenceAdmissionError";
  }
}

/** Coordinates all inference work through explicit resource lanes. Local
 * concurrency is bounded here and again by the active recipe; cloud media uses
 * its own independent bounded lane. */
export class InferenceScheduler {
  readonly #gpuLane: BoundedWorkLane<QueueJob>;
  readonly #cloudLane: BoundedWorkLane<QueueJob>;
  readonly #remoteMedia: RemoteMediaExecutor;
  readonly #remoteText: RemoteTextExecutor;
  readonly #streamBufferItems: number;
  readonly #streamBufferBytes: number;
  readonly #recordUsage: InferenceSchedulerOptions["recordUsage"];
  readonly #recordEvidence: InferenceSchedulerOptions["recordEvidence"];
  readonly #onLocalRecoveryNeeded: InferenceSchedulerOptions["onLocalRecoveryNeeded"];
  #pendingPinnedRestore = false;
  readonly #evidenceDeltas: EvidenceDeltaBuffer;
  #quiescing = false;
  #quiesceTask: Promise<void> | undefined;

  constructor(
    readonly routes: RouteResolver,
    readonly lifecycle: LifecycleManager,
    readonly events: LifecycleEventBus = lifecycle.events,
    options: InferenceSchedulerOptions = {},
  ) {
    this.#remoteMedia = options.remoteMedia ?? new RemoteMediaExecutor(lifecycle.adapters);
    this.#remoteText = new RemoteTextExecutor(lifecycle.adapters);
    this.#streamBufferItems = options.streamBufferItems ?? 64;
    this.#streamBufferBytes = options.streamBufferBytes ?? 1024 * 1024;
    this.#recordUsage = options.recordUsage;
    this.#recordEvidence = options.recordEvidence;
    this.#onLocalRecoveryNeeded = options.onLocalRecoveryNeeded;
    this.#evidenceDeltas = new EvidenceDeltaBuffer(options.recordEvidenceDeltas, {
      ...(options.evidenceDeltaBatchSize !== undefined ? { batchSize: options.evidenceDeltaBatchSize } : {}),
      ...(options.evidenceDeltaFlushIntervalMs !== undefined ? { flushIntervalMs: options.evidenceDeltaFlushIntervalMs } : {}),
    });
    this.#gpuLane = this.#createLane(options.gpuConcurrency ?? 1, options.gpuQueueCapacity ?? 256, true);
    this.#cloudLane = this.#createLane(options.cloudConcurrency ?? 4, options.cloudQueueCapacity ?? 64);
  }

  get queueDepth(): number { return this.#gpuLane.depth + this.#cloudLane.depth }

  resolveMediaParams(routeId: string, params: MediaGenerationRequest["params"], recipeId?: string): MediaGenerationRequest["params"] {
    const recipe = recipeId ? this.routes.resolveRecipe(recipeId) : this.routes.resolve(routeId).recipe;
    const adapter = this.lifecycle.adapters.getMedia(recipe.adapter);
    return adapter.resolveParams(recipe, params);
  }

  enqueue(routeId: string, input: Omit<InferenceRequest, "id" | "routeId">, externalSignal?: AbortSignal, context: WorkContext = {}, reservationId?: string): ScheduledStream {
    return this.#enqueue(routeId, input, externalSignal, undefined, undefined, context, reservationId);
  }

  enqueueRecipe(recipeId: string, input: Omit<InferenceRequest, "id" | "routeId">, externalSignal?: AbortSignal, options: RecipeEnqueueOptions = {}): ScheduledStream {
    this.routes.resolveRecipe(recipeId);
    return this.#enqueue(`recipe:${recipeId}`, input, externalSignal, recipeId, options.unloadAfterCompletion, options.context ?? {}, options.reservationId);
  }

  enqueueResolved(routeId: string, recipeId: string, input: Omit<InferenceRequest, "id" | "routeId">, externalSignal?: AbortSignal, context: WorkContext = {}): ScheduledStream {
    this.routes.resolveRecipe(recipeId);
    return this.#enqueue(routeId, input, externalSignal, recipeId, undefined, context);
  }

  enqueueMedia(routeId: string, input: Omit<MediaGenerationRequest, "id" | "routeId">, externalSignal: AbortSignal | undefined, options: MediaEnqueueOptions): ScheduledMediaJob {
    let lane: InferenceLane = "gpu";
    try {
      const recipe = options.recipeId ? this.routes.resolveRecipe(options.recipeId) : this.routes.resolve(routeId).recipe;
      const adapter = this.lifecycle.adapters.getMedia(recipe.adapter);
      lane = (adapter.executionLocation?.(recipe) ?? "local") === "remote" ? "cloud" : "gpu";
    } catch {
      // Resolution is repeated inside the lane so invalid requests fail through
      // the scheduled stream instead of escaping enqueue synchronously.
    }
    const id = options.jobId;
    if (!id.trim()) throw new TypeError("Media scheduler jobId must not be empty");
    // A completed local-media event can contain one artifact-sized atomic
    // payload before MediaJobService streams it into blob storage. It may cross
    // the ordinary event high-water mark, but it is the only buffered value;
    // progress events cannot accumulate behind it.
    const output = this.#outputChannel<MediaJobEvent>(true);
    const job: QueueJob = { kind: "media", id, routeId, ...(options.recipeId ? { recipeId: options.recipeId } : {}), ...(options.reservationId ? { reservationId: options.reservationId } : {}), lane, enqueuedAt: new Date().toISOString(), context: withDefaultPriority(options.context, "foreground"), mediaRequest: { ...input, id, routeId }, output, controller: new AbortController() };
    this.#attachAbort(job, externalSignal);
    this.#submit(job);
    return { jobId: id, lane, events: output, cancel: () => this.#lane(lane).cancel(job) };
  }

  enqueueWarm(routeId: string, externalSignal?: AbortSignal, context: WorkContext = {}): ScheduledWarmup {
    const recipeId = this.routes.resolve(routeId).recipe.id;
    const admitted = this.#gpuLane.snapshot();
    const existing = [...admitted.active, ...admitted.queued]
      .find((job): job is Extract<QueueJob, { kind: "warm" }> => job.kind === "warm" && job.reservationTtlMs === undefined && job.routeId === routeId && job.recipeId === recipeId);
    if (existing) {
      return { requestId: existing.id, result: existing.result.promise.then((value) => value as InstanceSnapshot), cancel: () => this.#gpuLane.cancel(existing) };
    }
    for (const job of [...admitted.active, ...admitted.queued]) {
      if (job.kind === "warm" && job.reservationTtlMs === undefined && job.routeId === routeId) this.#gpuLane.cancel(job);
    }
    const id = randomUUID();
    const result = deferred<InstanceSnapshot | LifecycleReservation>();
    const job: QueueJob = { kind: "warm", id, routeId, recipeId, lane: "gpu", enqueuedAt: new Date().toISOString(), context: withDefaultPriority(context, "background"), result, controller: new AbortController() };
    this.#attachAbort(job, externalSignal);
    this.#submit(job);
    this.#watchBackgroundPressure(job);
    return { requestId: id, result: result.promise.then((value) => value as InstanceSnapshot), cancel: () => this.#gpuLane.cancel(job) };
  }

  /** Rewarm the host-owned pinned Default through the same bounded lane as all
   * other work. Committed intent reservations naturally outrank this recovery
   * job through the lane's priority selector. */
  enqueuePinnedRestore(externalSignal?: AbortSignal, context: WorkContext = {}): ScheduledWarmup | undefined {
    const recipe = this.lifecycle.pinnedRecipe();
    if (!recipe) return undefined;
    const routeId = "default";
    const admitted = this.#gpuLane.snapshot();
    const existing = [...admitted.active, ...admitted.queued]
      .find((job): job is Extract<QueueJob, { kind: "warm" }> => job.kind === "warm" && job.reservationTtlMs === undefined && job.recipeId === recipe.id);
    if (existing) {
      return { requestId: existing.id, result: existing.result.promise.then((value) => value as InstanceSnapshot), cancel: () => this.#gpuLane.cancel(existing) };
    }
    const id = randomUUID();
    const result = deferred<InstanceSnapshot | LifecycleReservation>();
    const job: QueueJob = { kind: "warm", id, routeId, recipeId: recipe.id, lane: "gpu", enqueuedAt: new Date().toISOString(), context: withDefaultPriority(context, "background"), result, controller: new AbortController() };
    this.#attachAbort(job, externalSignal);
    this.#submit(job);
    return { requestId: id, result: result.promise.then((value) => value as InstanceSnapshot), cancel: () => this.#gpuLane.cancel(job) };
  }

  /** Queue a generic local resource reservation. The queue owns model
   * switching, so intent preparation cannot race an active chat/media job. */
  enqueueReservation(routeId: string, externalSignal?: AbortSignal, options: ReservationEnqueueOptions = {}): ScheduledReservation {
    const recipeId = this.routes.resolve(routeId).recipe.id;
    const id = randomUUID();
    const result = deferred<InstanceSnapshot | LifecycleReservation>();
    const job: QueueJob = {
      kind: "warm",
      id,
      routeId,
      recipeId,
      reservationTtlMs: options.ttlMs ?? this.lifecycle.residencyPolicy.intents.defaultTtlMs,
      lane: "gpu",
      enqueuedAt: new Date().toISOString(),
      context: withDefaultPriority(options.context, "committed"),
      result,
      controller: new AbortController(),
    };
    this.#attachAbort(job, externalSignal);
    this.#submit(job);
    this.#watchBackgroundPressure(job);
    return { requestId: id, result: result.promise.then((value) => value as LifecycleReservation), cancel: () => this.#gpuLane.cancel(job) };
  }

  snapshot(): InferenceQueueItem[] {
    return ([...this.#snapshotLane(this.#gpuLane), ...this.#snapshotLane(this.#cloudLane)])
      .sort((left, right) => left.status === right.status ? left.position - right.position : left.status === "running" ? -1 : 1);
  }

  cancel(requestId: string): boolean {
    for (const lane of [this.#gpuLane, this.#cloudLane]) {
      const item = [...lane.snapshot().active, ...lane.snapshot().queued].find((candidate) => candidate.id === requestId);
      if (item) return lane.cancel(item);
    }
    return false;
  }

  /** Drop only queued speculative warmups. Active work and committed
   * reservations are intentionally left untouched under pressure. */
  cancelBackgroundWarmups(): number {
    let cancelled = 0;
    for (const lane of [this.#gpuLane, this.#cloudLane]) {
      for (const job of [...lane.snapshot().queued]) {
        if (job.kind === "warm" && job.context.priority === "background" && lane.cancel(job)) cancelled += 1;
      }
    }
    return cancelled;
  }

  #watchBackgroundPressure(job: QueueJob): void {
    if (job.kind !== "warm" || job.context.priority !== "background" || !this.lifecycle.residencyPolicy.pressure.cancelBackgroundPrewarming) return;
    void this.lifecycle.resourcePressure().then((pressure) => {
      if (pressure === "critical") this.cancelBackgroundWarmups();
    });
  }

  async shutdown(): Promise<void> {
    await this.#quiesceTask;
    await Promise.all([this.#gpuLane.shutdown(), this.#cloudLane.shutdown()]);
    await this.lifecycle.stop("host-shutdown", "force");
  }

  /** Establish a reusable zero-work barrier, then unload the local runtime.
   * Unlike shutdown(), this lets a later desktop session submit new work. */
  async quiesce(reason = "hosting-plane-closed", releaseLocalRuntime?: () => Promise<void>): Promise<void> {
    if (this.#quiesceTask) return this.#quiesceTask;
    this.#quiescing = true;
    const task = (async () => {
      // Signal cancellation first, then release the dedicated runtime before
      // waiting for streams to settle. A stalled engine cannot hold its RAM
      // for the full drain timeout when the desktop is closing.
      const drains = Promise.all([this.#gpuLane.cancelAllAndWait(), this.#cloudLane.cancelAllAndWait()]);
      const preparations = this.lifecycle.cancelPreparations();
      let releaseError: unknown;
      try { await releaseLocalRuntime?.(); }
      catch (error) { releaseError = error; }
      await Promise.all([drains, preparations]);
      await this.lifecycle.stop(reason, "force");
      if (releaseError !== undefined) throw releaseError;
    })();
    this.#quiesceTask = task;
    try { await task; }
    finally {
      this.#quiescing = false;
      this.#quiesceTask = undefined;
    }
  }

  #enqueue(routeId: string, input: Omit<InferenceRequest, "id" | "routeId">, externalSignal: AbortSignal | undefined, recipeId: string | undefined, unloadAfterCompletion: boolean | undefined, context: WorkContext, reservationId?: string): ScheduledStream {
    let lane: InferenceLane = "gpu";
    let recipe: Recipe | undefined;
    try {
      recipe = recipeId ? this.routes.resolveRecipe(recipeId) : this.routes.resolve(routeId).recipe;
      const adapter = this.lifecycle.adapters.get(recipe.adapter);
      lane = (adapter.executionLocation?.(recipe) ?? "local") === "remote" ? "cloud" : "gpu";
    } catch {
      // Preserve scheduled error delivery for invalid route/recipe requests.
    }
    const id = randomUUID();
    const output = this.#outputChannel<InferenceDelta>();
    const effectiveReservationId = reservationId ?? context.reservationId;
    const job: QueueJob = { kind: "chat", id, routeId, lane, enqueuedAt: new Date().toISOString(), context: withDefaultPriority(context, "foreground"), request: { ...input, id, routeId }, output, controller: new AbortController(), ...(recipeId ? { recipeId } : {}), ...(unloadAfterCompletion ? { unloadAfterCompletion: true } : {}), ...(effectiveReservationId ? { reservationId: effectiveReservationId } : {}) };
    this.#attachAbort(job, externalSignal);
    // Persist admission intent before touching the live lane. This preserves
    // a forensic fact even when the request is rejected for a full/closed
    // queue, or arrives already aborted.
    this.#safeRecordEvidence(this.#evidenceFor(job, "queued", recipe));
    try {
      const accepted = this.#submit(job);
      if (!accepted) this.#safeRecordEvidence(this.#evidenceFor(job, "cancelled", recipe, { completedAt: new Date().toISOString(), error: serializeError(abortError()) }));
    } catch (error) {
      this.#safeRecordEvidence(this.#evidenceFor(job, "failed", recipe, { completedAt: new Date().toISOString(), error: serializeError(error) }));
      throw error;
    }
    return Object.assign(output, { requestId: id, cancel: () => this.#lane(lane).cancel(job) });
  }

  #createLane(concurrency: number, maxQueued: number, local = false): BoundedWorkLane<QueueJob> {
    return new BoundedWorkLane({
      concurrency,
      maxQueued,
      execute: (job) => this.#execute(job),
      settleQueuedCancellation: (job) => {
        failJob(job, abortError());
        if (job.kind === "chat") {
          let recipe: Recipe | undefined;
          try { recipe = job.recipeId ? this.routes.resolveRecipe(job.recipeId) : this.routes.resolve(job.routeId).recipe; } catch { /* preserve cancellation when configuration changed */ }
          this.#safeRecordEvidence(this.#evidenceFor(job, "cancelled", recipe, { error: serializeError(abortError()) }));
          void this.#safeRecordUsage(this.#chatUsage(job, recipe, "cancelled", new Date(), undefined));
        }
        job.detachExternalAbort?.();
      },
      onStateChange: (job, status, position, depth) => this.#publishQueue(job, status, position, depth),
      ownerOf: (job) => job.context.ownerUserId ?? "local",
      priorityOf: (job) => queuePriority(job.context.priority),
      ...(local ? { canStart: (job: QueueJob, active: readonly QueueJob[]) => this.#canStartLocal(job, active) } : {}),
    });
  }

  #recipeId(job: QueueJob): string {
    return job.recipeId ?? this.routes.resolve(job.routeId).recipe.id;
  }

  #canStartLocal(job: QueueJob, active: readonly QueueJob[]): boolean {
    if (!active.length) return true;
    // Only inference on the SAME model may share the local lane. Ownership
    // changes and reservation publication always execute exclusively.
    if (job.kind !== "chat" || active.some((item) => item.kind !== "chat")) return false;
    try {
      const recipeId = this.#recipeId(job);
      const recipe = this.routes.resolveRecipe(recipeId);
      return active.length < recipe.capabilities.maxConcurrentGenerations
        && active.every((item) => this.#recipeId(item) === recipeId);
    } catch { return false; }
  }

  #submit(job: QueueJob): boolean {
    if (job.controller.signal.aborted) {
      failJob(job, abortError());
      job.detachExternalAbort?.();
      return false;
    }
    if (this.#quiescing) {
      job.detachExternalAbort?.();
      throw new InferenceAdmissionError(job.lane, "scheduler_closed");
    }
    if (job.lane === "gpu" && job.context.priority !== "background") {
      // A real request supersedes speculative loads of a different model,
      // including an in-flight warmup. Cancellation still drains through the
      // lifecycle cleanup barrier before the new item can be admitted.
      const lane = this.#gpuLane.snapshot();
      for (const candidate of [...lane.queued, ...lane.active]) {
        if (candidate.kind !== "warm" || candidate.context.priority !== "background") continue;
        try { if (this.#recipeId(candidate) !== this.#recipeId(job)) this.#gpuLane.cancel(candidate); }
        catch { this.#gpuLane.cancel(candidate); }
      }
    }
    const result = this.#lane(job.lane).enqueue(job);
    if (result === "accepted") return true;
    job.detachExternalAbort?.();
    throw new InferenceAdmissionError(job.lane, result === "full" ? "queue_capacity" : "scheduler_closed");
  }

  async #execute(job: QueueJob): Promise<void> {
    const started = new Date();
    let chatRecipe: Recipe | undefined;
    let firstOutput: Date | undefined;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    const localTelemetry: LocalChatTelemetry = { generatedText: "", outputChunks: 0 };
    let startupTimer: ReturnType<typeof setInterval> | undefined;
    let reportStartup: (() => void) | undefined;
    let evidenceDeltaSequence = 0;
    let evidenceRecipe: Recipe | undefined;
    try {
      if (job.kind === "chat") {
        chatRecipe = job.recipeId ? this.routes.resolveRecipe(job.recipeId) : this.routes.resolve(job.routeId).recipe;
        evidenceRecipe = chatRecipe;
        const initial = job.lane === "gpu" ? this.lifecycle.snapshot() : undefined;
        let startupPhase: "engine" | "prompt" | "first-token" = job.lane === "cloud"
          || (initial?.recipeId === chatRecipe.id && (initial.state === "READY" || initial.state === "BUSY")) ? "prompt" : "engine";
        let observedLoadId: string | undefined;
        let lastStartup = "";
        const publishStartup = () => {
          try {
            const snapshot = job.lane === "gpu" ? this.lifecycle.snapshot() : undefined;
            // A recipe id is not a load-attempt identity. After an aborted
            // load the lifecycle retains its terminal trace for diagnostics,
            // so a new request for the same recipe must not briefly inherit
            // those failed steps before #loadRecipe resets them.
            const activeLoad = snapshot?.state === "PREPARING" || snapshot?.state === "LOADING";
            if (snapshot && snapshot.startupRecipeId === chatRecipe?.id && (activeLoad || snapshot.id !== initial?.id)) {
              observedLoadId = snapshot.id;
              if (activeLoad && startupPhase !== "first-token") startupPhase = "engine";
            }
            const matching = observedLoadId !== undefined && snapshot?.id === observedLoadId && snapshot.startupRecipeId === chatRecipe?.id;
            const data = { requestId: job.id, ...(job.context.runId ? { runId: job.context.runId } : {}), phase: startupPhase,
              ...(observedLoadId ? { loadId: observedLoadId } : {}),
              steps: matching ? snapshot?.startupSteps ?? [] : [],
              ...(matching && startupPhase === "engine" && snapshot?.startupProgress ? { progress: snapshot.startupProgress } : {}),
            };
            const key = JSON.stringify(data);
            if (key === lastStartup) return;
            lastStartup = key;
            this.events.requestStartupUpdated(data);
          } catch { /* Optional UI telemetry must not interrupt inference. */ }
        };
        reportStartup = publishStartup;
        publishStartup();
        startupTimer = setInterval(publishStartup, 200);
        this.#safeRecordEvidence(this.#evidenceFor(job, "running", chatRecipe, { startedAt: started.toISOString(), engine: this.#engineEvidence(job.lane) }));
        const execution = job.lane === "cloud" ? this.#remoteText : this.lifecycle;
        for await (const delta of execution.run(chatRecipe, job.request, job.controller.signal, {
          onInferenceStarted: () => { localTelemetry.inferenceStarted = new Date(); startupPhase = "prompt"; publishStartup(); },
          ...(job.reservationId ? { reservationId: job.reservationId } : {}),
        })) {
          if (!firstOutput && (delta.text || delta.reasoning || delta.toolCalls?.length)) {
            firstOutput = new Date(); startupPhase = "first-token"; publishStartup(); clearInterval(startupTimer); startupTimer = undefined;
          }
          const generated = generatedDeltaText(delta);
          if (generated) {
            localTelemetry.generatedText += generated;
            localTelemetry.outputChunks += 1;
          }
          if (delta.promptTokens !== undefined) promptTokens = delta.promptTokens;
          if (delta.completionTokens !== undefined) completionTokens = delta.completionTokens;
          this.#evidenceDeltas.enqueue({ evidenceId: job.id, sequence: ++evidenceDeltaSequence, timestamp: new Date().toISOString(), delta });
          await job.output.push(delta, job.controller.signal);
        }
        if (job.unloadAfterCompletion && job.lane === "gpu") {
          await this.lifecycle.stop(`recipe-test:${chatRecipe.id}`, "graceful");
          if (!this.#quiescing) {
            this.#pendingPinnedRestore = true;
          }
        }
      } else if (job.kind === "media") {
        const recipe = job.recipeId ? this.routes.resolveRecipe(job.recipeId) : this.routes.resolve(job.routeId).recipe;
        const events = job.lane === "cloud"
          ? this.#remoteMedia.run(recipe, job.mediaRequest, job.controller.signal)
          : this.lifecycle.runMedia(recipe, job.mediaRequest, job.controller.signal, job.reservationId ? { reservationId: job.reservationId } : {});
        // Correlate progress with this queue slot and persist it through the
        // media event stream; clients must never borrow another load's health.
        let startupKey = "";
        let observedMediaLoad = false;
        const previousLoadId = this.lifecycle.snapshot().id;
        const publishMediaStartup = () => {
          if (job.lane !== "gpu") return;
          const snapshot = this.lifecycle.snapshot();
          if (snapshot.startupRecipeId !== recipe.id || !["PREPARING", "LOADING", "READY", "BUSY", "FAILED"].includes(snapshot.state)) return;
          if (["PREPARING", "LOADING"].includes(snapshot.state)) observedMediaLoad = true;
          if (snapshot.state === "FAILED" && snapshot.id !== previousLoadId) observedMediaLoad = true;
          if (!observedMediaLoad) return;
          const steps = snapshot.startupSteps ?? [];
          const key = JSON.stringify(steps);
          if (!steps.length || key === startupKey) return;
          startupKey = key;
          void job.output.push({ type: "startup", steps }, job.controller.signal).catch(() => undefined);
        };
        startupTimer = setInterval(publishMediaStartup, 200);
        reportStartup = publishMediaStartup;
        let generationError: unknown;
        let generationCompleted = false;
        try {
          for await (const event of events) {
            publishMediaStartup();
            if (startupTimer) { clearInterval(startupTimer); startupTimer = undefined; }
            if (event.type === "completed") generationCompleted = true;
            await job.output.push(event, job.controller.signal);
          }
        } catch (error) {
          generationError = error;
          throw error;
        } finally {
          if (job.lane === "gpu" && !this.#quiescing) {
            try {
              this.lifecycle.suspendMediaEviction(recipe);
              const outcome = generationError
                ? isAbort(generationError) ? "cancelled" : "failed"
                : generationCompleted ? "completed" : "failed";
              const pressure = await this.lifecycle.resourcePressure();
              if (pressure === "critical" && this.lifecycle.residencyPolicy.pressure.cancelBackgroundPrewarming) {
                this.cancelBackgroundWarmups();
              }
              const action = mediaGenerationResidencyAction(this.lifecycle.residencyPolicy, outcome, true, pressure);
              if (action.type === "retain") {
                this.#pendingPinnedRestore = false;
                await this.lifecycle.retainAfterGeneration(recipe, action.durationMs);
              } else if (action.type === "restore-pinned") {
                this.lifecycle.releaseMediaResidency(recipe);
                this.#pendingPinnedRestore = true;
              }
            } catch (error) { if (!generationError) throw error; }
          }
        }
      } else if (job.kind === "warm") {
        const recipe = this.routes.resolveRecipe(job.recipeId);
        if (job.controller.signal.aborted) throw abortError();
        if (job.context.priority === "background" && this.lifecycle.hasReservationForOtherRecipe(recipe.id)) {
          // A speculative reservation is no more authoritative than a normal
          // warmup. It must not displace a committed model hold.
          throw abortError();
        }
        if (job.reservationTtlMs !== undefined) {
          job.result.resolve(await this.lifecycle.reserve(recipe, job.controller.signal, { ttlMs: job.reservationTtlMs }));
        } else if (this.lifecycle.hasReservationForOtherRecipe(recipe.id)) {
          // A committed intent already owns another runtime. Treat this
          // speculative warm as satisfied without switching away from it.
          job.result.resolve(this.lifecycle.snapshot());
        } else {
          job.result.resolve(await this.lifecycle.warm(recipe, job.controller.signal));
        }
      }
      if (job.kind === "chat") {
        await this.#evidenceDeltas.flush(job.id);
        this.#safeRecordEvidence(this.#evidenceFor(job, "completed", evidenceRecipe ?? chatRecipe, {
          completedAt: new Date().toISOString(),
          response: evidenceResponse(promptTokens, completionTokens),
          engine: this.#engineEvidence(job.lane),
        }));
        await this.#safeRecordUsage(this.#chatUsage(job, chatRecipe, "completed", started, firstOutput, promptTokens, completionTokens, undefined, localTelemetry));
      }
      // Make terminal usage durable before consumers can observe EOF and
      // immediately refresh the Usage page.
      closeJob(job);
    } catch (error) {
      reportStartup?.();
      if (job.kind === "chat") {
        await this.#evidenceDeltas.flush(job.id);
        const status = isAbort(error) ? "cancelled" : "failed" as const;
        this.#safeRecordEvidence(this.#evidenceFor(job, status, evidenceRecipe ?? chatRecipe, {
          completedAt: new Date().toISOString(),
          response: evidenceResponse(promptTokens, completionTokens),
          error: serializeError(error),
          engine: this.#engineEvidence(job.lane),
        }));
        await this.#safeRecordUsage(this.#chatUsage(job, chatRecipe, status, started, firstOutput, promptTokens, completionTokens, error, localTelemetry));
      }
      failJob(job, error);
      throw error;
    } finally {
      if (startupTimer) clearInterval(startupTimer);
      job.detachExternalAbort?.();
    }
  }

  #chatUsage(job: Extract<QueueJob, { kind: "chat" }>, recipe: Recipe | undefined, status: RequestUsageRecord["status"], started: Date, firstOutput?: Date, promptTokens?: number, completionTokens?: number, error?: unknown, localTelemetry?: LocalChatTelemetry): RequestUsageRecord {
    const completed = new Date();
    const enqueued = new Date(job.enqueuedAt);
    const inferenceStarted = localTelemetry?.inferenceStarted;
    const responseDurationMs = inferenceStarted ? Math.max(0, completed.getTime() - inferenceStarted.getTime()) : undefined;
    const outputDelivery = localTelemetry?.outputChunks === 1 ? "atomic" : localTelemetry?.outputChunks && localTelemetry.outputChunks > 1 ? "streamed" : undefined;
    const estimatedCompletionTokens = completionTokens === undefined && localTelemetry?.generatedText
      ? estimateTokens(localTelemetry.generatedText)
      : undefined;
    const metadata = {
      ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
      ...(inferenceStarted ? { modelLoadMs: Math.max(0, inferenceStarted.getTime() - started.getTime()) } : {}),
      ...(localTelemetry?.outputChunks ? { observedOutputChunks: localTelemetry.outputChunks } : {}),
      ...(outputDelivery ? { outputDelivery } : {}),
      ...(estimatedCompletionTokens !== undefined ? { estimatedCompletionTokens, tokenEstimateMethod: "utf8-bytes-per-four" } : {}),
    };
    const ttftOrigin = inferenceStarted ?? started;
    return {
      id: job.id, kind: "chat", status, routeId: job.routeId,
      ...(recipe ? { recipeId: recipe.id, playbookId: recipe.playbookId, adapter: recipe.adapter, modelId: recipe.modelId } : {}),
      ...visibleContext(job.context), executionLane: job.lane, enqueuedAt: job.enqueuedAt,
      startedAt: started.toISOString(), ...(firstOutput ? { firstOutputAt: firstOutput.toISOString() } : {}),
      completedAt: completed.toISOString(), queueWaitMs: Math.max(0, started.getTime() - enqueued.getTime()),
      ...(firstOutput ? { ttftMs: Math.max(0, firstOutput.getTime() - ttftOrigin.getTime()), generationMs: Math.max(0, completed.getTime() - firstOutput.getTime()) } : {}),
      durationMs: Math.max(0, completed.getTime() - started.getTime()),
      ...(promptTokens !== undefined ? { promptTokens } : {}), ...(completionTokens !== undefined ? { completionTokens } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
      ...(error ? { errorCode: error instanceof Error ? error.name : "inference_failed" } : {}),
    };
  }

  async #safeRecordUsage(record: RequestUsageRecord): Promise<void> {
    try { await this.#recordUsage?.(record); } catch { /* accounting is fail-open */ }
  }

  #safeRecordEvidence(record: InferenceEvidenceRecord): void {
    try { this.#recordEvidence?.(record); } catch { /* diagnostics are fail-open */ }
  }

  #engineEvidence(lane: InferenceLane): Record<string, unknown> {
    return lane === "gpu"
      ? { executionLane: lane, lifecycle: this.lifecycle.snapshot(), diagnostics: this.lifecycle.diagnostics() }
      : { executionLane: lane };
  }

  #evidenceFor(
    job: Extract<QueueJob, { kind: "chat" }>,
    status: InferenceEvidenceRecord["status"],
    recipe?: Recipe,
    patch: Partial<Pick<InferenceEvidenceRecord, "startedAt" | "completedAt" | "response" | "error" | "engine" | "metadata">> = {},
  ): InferenceEvidenceRecord {
    return {
      id: job.id,
      kind: "chat",
      status,
      routeId: job.routeId,
      executionLane: job.lane,
      enqueuedAt: job.enqueuedAt,
      request: recordableRequest(job.request),
      ...(recipe ? { recipeId: recipe.id, adapter: recipe.adapter, modelId: recipe.modelId } : {}),
      ...(job.context.ownerUserId ? { ownerUserId: job.context.ownerUserId } : {}),
      ...(job.context.sessionId ? { sessionId: job.context.sessionId } : {}),
      ...(job.context.runId ? { runId: job.context.runId } : {}),
      ...(recipe ? { metadata: { recipeSnapshot: recipeEvidenceSnapshot(recipe) } } : {}),
      ...patch,
    };
  }

  #attachAbort(job: QueueJob, externalSignal?: AbortSignal): void {
    if (!externalSignal) return;
    const abort = () => this.#lane(job.lane).cancel(job);
    if (externalSignal.aborted) abort();
    else {
      externalSignal.addEventListener("abort", abort, { once: true });
      job.detachExternalAbort = () => externalSignal.removeEventListener("abort", abort);
    }
  }

  #lane(lane: InferenceLane): BoundedWorkLane<QueueJob> { return lane === "gpu" ? this.#gpuLane : this.#cloudLane }

  #outputChannel<T>(allowSingleOversizedItem = false): AsyncChannel<T> {
    return new AsyncChannel<T>({
      capacity: this.#streamBufferItems,
      maxBufferedSize: this.#streamBufferBytes,
      sizeOf: serializedSize,
      allowSingleOversizedItem,
    });
  }

  #snapshotLane(lane: BoundedWorkLane<QueueJob>): InferenceQueueItem[] {
    const snapshot = lane.snapshot();
    return [
      ...snapshot.active.map((job) => queueItem(job, "running", 0)),
      ...snapshot.queued.map((job, index) => queueItem(job, "queued", index + 1)),
    ];
  }

  #publishQueue(job: QueueJob, status: WorkLaneStatus, position: number, depth: number): void {
    this.events.queueUpdated({ requestId: job.id, routeId: job.routeId, kind: job.kind, lane: job.lane, position, depth, status, ...visibleContext(job.context) });
    if (job.lane === "gpu" && ["completed", "failed", "cancelled"].includes(status)) {
      // Run after the lane releases the finished item and admits queued work.
      // Failure delivery must never wait for another model to reload.
      queueMicrotask(() => {
        if (!this.#pendingPinnedRestore || this.#quiescing || this.#gpuLane.depth > 0) return;
        this.#pendingPinnedRestore = false;
        if (this.#onLocalRecoveryNeeded) {
          void Promise.resolve().then(this.#onLocalRecoveryNeeded).catch(() => undefined);
        } else {
          try { void this.enqueuePinnedRestore()?.result.catch(() => undefined); }
          catch { /* Closed admission: the next explicit request can recover. */ }
        }
      });
    }
  }
}

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void }
function deferred<T>(): Deferred<T> { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject } }
function failJob(job: QueueJob, error: unknown): void { if (job.kind === "warm") job.result.reject(error); else job.output.fail(error) }
function closeJob(job: QueueJob): void { if (job.kind === "chat" || job.kind === "media") job.output.close() }
function abortError(): Error { const error = new Error("Inference request was cancelled"); error.name = "AbortError"; return error }
function queueItem(job: QueueJob, status: "running" | "queued", position: number): InferenceQueueItem { return { id: job.id, routeId: job.routeId, kind: job.kind, lane: job.lane, status, position, enqueuedAt: job.enqueuedAt, context: visibleContext(job.context) } }
function visibleContext(context: WorkContext): WorkContext { const { reservationId: _reservationId, ...visible } = context; return visible; }
function withDefaultPriority(context: WorkContext | undefined, fallback: ExecutionIntentPriority): WorkContext {
  return { ...(context ?? {}), priority: context?.priority ?? fallback };
}
function queuePriority(priority: ExecutionIntentPriority | undefined): number {
  // Keep ordinary foreground/background FIFO behavior stable. A committed
  // intent is the only class that must jump ahead of speculative warming.
  return priority === "committed" ? 2 : 1;
}
function serializedSize(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8") }
function isAbort(error: unknown): boolean { return error instanceof Error && error.name === "AbortError" }
function serializeError(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { name: error.name, message: error.message, ...(error.stack ? { stack: error.stack } : {}) }
    : { name: "UnknownError", message: String(error) };
}
function recordableRequest(request: InferenceRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(request)) as Record<string, unknown>;
}
function evidenceResponse(promptTokens?: number, completionTokens?: number): Record<string, unknown> {
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
  };
}
function recipeEvidenceSnapshot(recipe: Recipe): Record<string, unknown> {
  return JSON.parse(JSON.stringify({
    id: recipe.id,
    playbookId: recipe.playbookId,
    displayName: recipe.displayName,
    adapter: recipe.adapter,
    modelId: recipe.modelId,
    ...(recipe.executionClass ? { executionClass: recipe.executionClass } : {}),
    contextTokens: recipe.contextTokens,
    capabilities: recipe.capabilities,
    lifecycle: recipe.lifecycle,
    configuration: recipe.configuration,
    ...(Object.prototype.hasOwnProperty.call(recipe, "speculativeDecoding") ? { speculativeDecoding: recipe.speculativeDecoding } : {}),
  })) as Record<string, unknown>;
}
function estimateTokens(text: string): number { return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4)) }
function generatedDeltaText(delta: InferenceDelta): string {
  const toolText = delta.toolCalls?.flatMap((call) => [call.id, call.function?.name, call.function?.arguments]).filter((value): value is string => Boolean(value)).join("") ?? "";
  return `${delta.text}${delta.reasoning ?? ""}${toolText}`;
}
