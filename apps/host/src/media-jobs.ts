import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type {
  ArtifactRecord,
  MediaGenerationParams,
  MediaGenerationReference,
  MediaGenerationResult,
  MediaJobEvent,
  MediaJobRecord,
  MediaJobStatus,
  MediaModality,
  Recipe,
  RequestUsageRecord,
  MediaPromptProvenance,
  MediaResolutionMode,
  MediaResolutionTrace,
} from "@fitz/protocol";
import { classifyArtifact, imageDimensions, normalizeMimeType, validateMediaGenerationParams, type ImageDimensions } from "@fitz/media";
import { InferenceAdmissionError, type InferenceScheduler, type RouteResolver, type ScheduledMediaJob } from "@fitz/inference-core";
import { SecurityPolicyError, type AuthenticatedPrincipal, type SecurityService } from "@fitz/security";
import { ArtifactQuotaExceededError, BlobSizeLimitError, type ArtifactRepository, type BlobSource, type MediaJobEventEnvelope, type SqliteStore } from "@fitz/storage";
import type { ExecutionIntentManager } from "./execution-intents.js";

export interface MediaSubmitInput {
  routeId: string;
  clientRequestId?: string;
  recipeId?: string;
  sourceJobId?: string;
  modality: MediaModality;
  params: MediaGenerationParams;
  sessionId?: string;
  userId?: string;
  deviceId?: string;
  executionIntentId?: string;
  promptProvenance?: MediaPromptProvenance;
}

export interface MediaJobCoordinatorOptions {
  store: SqliteStore;
  artifacts: ArtifactRepository;
  scheduler: InferenceScheduler;
  routes: RouteResolver;
  executionIntents?: ExecutionIntentManager;
  security?: SecurityService;
}

/** Kind-aware artifact caps (§5.11): image ≤ 25 MiB, audio ≤ 200 MiB, video ≤ 1 GiB.
 *  Configurable via the `mediaArtifactLimits` store setting. */
const DEFAULT_ARTIFACT_LIMITS: Record<MediaModality, number> = {
  image: 25 * 1024 * 1024,
  audio: 200 * 1024 * 1024,
  video: 1024 * 1024 * 1024,
};

const MAX_ARTIFACT_NAME_LENGTH = 160;

export class ArtifactTooLargeError extends Error {
  constructor(readonly modality: MediaModality, readonly byteSize: number, readonly limit: number) {
    super(`Generated ${modality} exceeds the ${limit} byte artifact limit`);
    this.name = "ArtifactTooLargeError";
  }
}

/** The durable media record was created, but its bounded execution lane could
 * not admit it. The job id lets clients inspect or retry the recorded failure. */
export class MediaJobAdmissionError extends Error {
  constructor(readonly jobId: string, readonly admission: InferenceAdmissionError) {
    super(admission.message, { cause: admission });
    this.name = "MediaJobAdmissionError";
  }
}

export class MediaCoordinatorClosedError extends Error {
  constructor() {
    super("Media generation is shutting down");
    this.name = "MediaCoordinatorClosedError";
  }
}

/** Durable media job service (§5.6): submit/poll/cancel over bounded resource lanes,
 *  sequenced event persistence (`media_job_events`), artifact write-back on
 *  completion, credit ledger append, quota enforcement, and restart recovery
 *  (recoverInterruptedMediaJobs runs at host boot, outside this class). */
export class MediaJobCoordinator {
  readonly #store: SqliteStore;
  readonly #artifacts: ArtifactRepository;
  readonly #scheduler: InferenceScheduler;
  readonly #routes: RouteResolver;
  readonly #security: SecurityService | undefined;
  readonly #executionIntents: ExecutionIntentManager | undefined;
  readonly #active = new Map<string, ScheduledMediaJob>();
  readonly #consumers = new Map<string, Promise<void>>();
  readonly #admissions = new Set<Promise<MediaJobRecord>>();
  readonly #requests = new Map<string, { scope: string; promise: Promise<MediaJobRecord> }>();
  readonly #listeners = new Map<string, Set<(event: MediaJobEventEnvelope) => void>>();
  #accepting = true;

  constructor(options: MediaJobCoordinatorOptions) {
    this.#store = options.store;
    this.#artifacts = options.artifacts;
    this.#scheduler = options.scheduler;
    this.#routes = options.routes;
    this.#security = options.security;
    this.#executionIntents = options.executionIntents;
  }

  /** Resolve → validate → authorize → quota → durable record → enqueue.
   *  The job's id is the scheduler's job id, so the durable record and the queue
   *  slot always agree. Returns the freshly created queued record. */
  async submit(input: MediaSubmitInput, principal?: AuthenticatedPrincipal): Promise<MediaJobRecord> {
    const owner = principal?.user.id ?? input.userId;
    const key = input.clientRequestId;
    const scope = JSON.stringify([owner, input.sessionId, input.routeId, input.modality, input.sourceJobId]);
    if (key) {
      const existing = this.#store.mediaJobForClientRequest(key);
      if (existing) {
        if (JSON.stringify([existing.createdByUserId, existing.sessionId, existing.routeId, existing.modality, existing.sourceJobId]) !== scope) {
          throw new SecurityPolicyError("Request identity is already in use");
        }
        return existing;
      }
      const pending = this.#requests.get(key);
      if (pending) {
        if (pending.scope !== scope) throw new SecurityPolicyError("Request identity is already in use");
        return pending.promise;
      }
    }
    const promise = this.#submit(input, principal);
    this.#admissions.add(promise);
    if (key) this.#requests.set(key, { scope, promise });
    try { return await promise; }
    finally {
      this.#admissions.delete(promise);
      if (key) this.#requests.delete(key);
    }
  }

  async #submit(input: MediaSubmitInput, principal?: AuthenticatedPrincipal): Promise<MediaJobRecord> {
    if (!this.#accepting) throw new MediaCoordinatorClosedError();
    if (input.promptProvenance && input.promptProvenance.selectedPrompt.trim() !== input.params.prompt.trim()) {
      throw new TypeError("promptProvenance.selectedPrompt must match params.prompt");
    }
    const resolved = this.#routes.resolve(input.routeId); // route still owns authorization and modality
    const route = resolved.route;
    const recipe = input.recipeId ? this.#routes.resolveRecipe(input.recipeId) : resolved.recipe;
    const kind = route.kind ?? "chat";
    if (kind !== input.modality) {
      throw new TypeError(`Route ${route.id} is a ${kind} route and cannot generate ${input.modality}`);
    }
    if (!recipe.capabilities.modalities?.output.includes(input.modality)) {
      throw new TypeError(`Recipe ${recipe.id} does not generate ${input.modality}`);
    }
    if (principal && !this.#security?.authorizeRoute(principal, route.id)) {
      throw new SecurityPolicyError("Route access denied");
    }
    const creditCostCents = creditCostCentsFor(recipe);
    if (principal && this.#security) {
      this.#security.enforceMediaQuota(principal, {
        modality: input.modality,
        ...(creditCostCents !== undefined ? { creditCostCents } : {}),
      });
    }

    const validatedParams = validateMediaGenerationParams(input.params);
    const typedParams = this.#resolveReferenceModalities(validatedParams);
    const resolutionMode = mediaResolutionMode(validatedParams);
    const requestedSize = validatedParams.size;
    const geometryParams = await this.#preserveEditSourceGeometry(typedParams);
    const requestedParams = constrainMediaParams(geometryParams, recipe);
    this.#validateRecipeReferences(requestedParams, recipe);
    const resolvedParams = this.#scheduler.resolveMediaParams(route.id, requestedParams, input.recipeId);
    const params = await this.#preserveAnimationAspectRatio(resolvedParams, recipe);
    const defaults = isRecord(recipe.configuration.defaults) ? recipe.configuration.defaults : undefined;
    const defaultSize = typeof defaults?.resolution === "string" ? defaults.resolution : undefined;
    const effectiveSize = params.size ?? defaultSize;
    const resolution: MediaResolutionTrace = {
      mode: resolutionMode,
      ...(requestedSize !== undefined ? { requestedSize } : {}),
      ...(effectiveSize !== undefined ? { effectiveSize } : {}),
    };
    const executionParams = await this.#materializeReferences(params);
    if (!this.#accepting) throw new MediaCoordinatorClosedError();
    const reservationId = input.executionIntentId
      ? await this.#executionIntents?.adopt(input.executionIntentId, route.id, recipe.id, principal?.user.id)
      : undefined;
    const intentPriority = input.executionIntentId
      ? this.#executionIntents?.getPriority(input.executionIntentId)
      : undefined;
    if (!this.#accepting) {
      if (input.executionIntentId) await this.#executionIntents?.release(input.executionIntentId);
      throw new MediaCoordinatorClosedError();
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const record: MediaJobRecord = {
      id,
      ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
      ...(input.sourceJobId ? { sourceJobId: input.sourceJobId } : {}),
      routeId: route.id,
      modality: input.modality,
      status: "queued",
      execution: {
        recipeId: recipe.id,
        recipeDisplayName: recipe.displayName,
        modelId: recipe.modelId,
        adapter: recipe.adapter,
      },
      params,
      resolution,
      ...(input.promptProvenance ? { promptProvenance: input.promptProvenance } : {}),
      enqueuedAt: now,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(principal ? { createdByUserId: principal.user.id } : input.userId ? { createdByUserId: input.userId } : {}),
      ...(principal?.device ? { createdByDeviceId: principal.device.id } : input.deviceId ? { createdByDeviceId: input.deviceId } : {}),
      ...(creditCostCents !== undefined ? { creditCostCents } : {}),
    };
    try {
      this.#store.createMediaJob(record);
    } catch (error) {
      if (input.executionIntentId) await this.#executionIntents?.release(input.executionIntentId);
      throw error;
    }
    let scheduled: ScheduledMediaJob;
    try {
      scheduled = this.#scheduler.enqueueMedia(route.id, {
        modality: input.modality,
        params: executionParams,
        ...(principal ? { userId: principal.user.id } : input.userId ? { userId: input.userId } : {}),
      }, undefined, {
        jobId: id,
        ...(input.recipeId ? { recipeId: input.recipeId } : {}),
        ...(reservationId ? { reservationId } : {}),
        context: { ...(principal ? { ownerUserId: principal.user.id } : input.userId ? { ownerUserId: input.userId } : {}), ...(principal?.device ? { ownerDeviceId: principal.device.id } : input.deviceId ? { ownerDeviceId: input.deviceId } : {}), ...(input.sessionId ? { sessionId: input.sessionId } : {}), ...(input.executionIntentId ? { intentId: input.executionIntentId } : {}), ...(intentPriority ? { priority: intentPriority } : {}), label: `${input.modality} generation` },
      });
    } catch (error) {
      if (error instanceof InferenceAdmissionError) {
        this.#fail(id, error.message, error.reason);
        if (input.executionIntentId) await this.#executionIntents?.release(input.executionIntentId);
        throw new MediaJobAdmissionError(id, error);
      }
      this.#fail(id, errorMessage(error), "scheduler_admission_failed");
      if (input.executionIntentId) await this.#executionIntents?.release(input.executionIntentId);
      throw error;
    }
    this.#active.set(id, scheduled);
    // The channel buffers everything pushed before this consumer attaches, so the
    // durable record always exists before any of its events are persisted.
    const consumer = this.#consume(id, scheduled);
    this.#consumers.set(id, consumer);
    void consumer.then(
      () => this.#consumers.delete(id),
      () => this.#consumers.delete(id),
    );
    return this.#store.getMediaJob(id)!;
  }

  /** Provider adapters receive self-contained data URLs while the durable job
   * record keeps compact artifact ids. This keeps blob payloads out of SQLite
   * and lets local/remote media engines consume the same reference contract. */
  async #materializeReferences(params: MediaGenerationParams): Promise<MediaGenerationParams> {
    if (!params.refs?.length) return params;
    const refs: MediaGenerationReference[] = [];
    for (const ref of params.refs) {
      if ("url" in ref) {
        refs.push(ref);
        continue;
      }
      const artifact = this.#store.getArtifact(ref.artifactId);
      if (!artifact) throw new TypeError(`Reference artifact not found: ${ref.artifactId}`);
      const modality = mediaModalityForArtifact(artifact);
      if (!modality) throw new TypeError(`Reference artifact is not image, video, or audio media: ${ref.artifactId}`);
      if (ref.modality && ref.modality !== modality) throw new TypeError(`Reference artifact ${ref.artifactId} is ${modality}, not ${ref.modality}`);
      const bytes = await this.#artifacts.read(ref.artifactId);
      if (!bytes) throw new TypeError(`Reference artifact content is unavailable: ${ref.artifactId}`);
      refs.push({
        url: `data:${artifact.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
        modality,
        ...(ref.role ? { role: ref.role } : {}),
      });
    }
    return { ...params, refs };
  }

  /** Resolves reference modalities from durable artifact metadata before the
   * job is recorded. This makes retries deterministic and lets admission
   * validate per-modality recipe limits without reading blob payloads. */
  #resolveReferenceModalities(params: MediaGenerationParams): MediaGenerationParams {
    if (!params.refs?.length) return params;
    const refs = params.refs.map((ref, index): MediaGenerationReference => {
      if ("artifactId" in ref) {
        const artifact = this.#store.getArtifact(ref.artifactId);
        if (!artifact) throw new TypeError(`Reference artifact not found: ${ref.artifactId}`);
        const modality = mediaModalityForArtifact(artifact);
        if (!modality) throw new TypeError(`Reference artifact is not image, video, or audio media: ${ref.artifactId}`);
        if (ref.modality && ref.modality !== modality) throw new TypeError(`Reference artifact ${ref.artifactId} is ${modality}, not ${ref.modality}`);
        return { artifactId: ref.artifactId, modality, ...(ref.role ? { role: ref.role } : {}) };
      }
      const modality = ref.modality ?? mediaModalityForUrl(ref.url)
        ?? (params.operation === "edit" || params.operation === "animate" ? "image" : undefined);
      if (!modality) throw new TypeError(`Reference ${index + 1} must declare whether it is image, video, or audio media`);
      return { url: ref.url, modality, ...(ref.role ? { role: ref.role } : {}) };
    });
    return { ...params, refs };
  }

  #validateRecipeReferences(params: MediaGenerationParams, recipe: Recipe): void {
    const capabilities = recipe.capabilities.modalities;
    const operation = params.operation ?? "generate";
    if (capabilities?.operations && !capabilities.operations.includes(operation)) {
      throw new TypeError(`Recipe ${recipe.id} does not support the ${operation} media operation`);
    }
    if (!params.refs?.length) return;
    if (!capabilities) throw new TypeError(`Recipe ${recipe.id} does not accept media references`);
    const counts: Record<MediaModality, number> = { image: 0, video: 0, audio: 0 };
    for (const ref of params.refs) {
      const modality = ref.modality ?? "image";
      if (!capabilities.input.includes(modality)) throw new TypeError(`Recipe ${recipe.id} does not accept ${modality} references`);
      counts[modality]++;
    }
    if (operation === "edit" || operation === "animate") {
      const sources = params.refs.filter((reference) => reference.role === "source");
      if (sources.length !== 1) throw new TypeError(`${operation} operation requires exactly one source reference`);
      if (sources[0]?.modality !== "image") throw new TypeError(`${operation} operation source must be an image`);
    }
    if (operation === "reference" && params.refs.some((reference) => reference.role === "source")) {
      throw new TypeError("reference operation accepts context references, not a source reference");
    }
    const limits = capabilities.limits;
    if (typeof limits?.maxRefs === "number" && params.refs.length > limits.maxRefs) {
      throw new TypeError(`Recipe ${recipe.id} accepts at most ${limits.maxRefs} references`);
    }
    for (const modality of ["image", "video", "audio"] as const) {
      const maximum = limits?.maxRefsByModality?.[modality];
      if (typeof maximum === "number" && counts[modality] > maximum) {
        throw new TypeError(`Recipe ${recipe.id} accepts at most ${maximum} ${modality} references`);
      }
    }
  }

  /** Animation resolutions are a bounding canvas, not permission to distort
   * the source. Fit its aspect ratio inside that canvas and retain the recipe's
   * spatial grid so image and video latents remain compatible. */
  async #preserveAnimationAspectRatio(params: MediaGenerationParams, recipe: Recipe): Promise<MediaGenerationParams> {
    const source = params.refs?.find((reference) => reference.role === "source");
    if (params.operation !== "animate" || !source) return params;
    const defaults = isRecord(recipe.configuration.defaults) ? recipe.configuration.defaults : undefined;
    const budget = parseResolution(params.size ?? (typeof defaults?.resolution === "string" ? defaults.resolution : undefined));
    if (!budget) return params;
    const sourceDimensions = await this.#referenceDimensions(source);
    if (!sourceDimensions) return params;
    const configuredGrid = recipe.configuration.sizeGrid;
    const grid = typeof configuredGrid === "number" && Number.isSafeInteger(configuredGrid) && configuredGrid > 0 ? configuredGrid : 1;
    return { ...params, size: fitAspectRatio(sourceDimensions, budget, grid) };
  }

  /** Image edits preserve the actual source geometry unless the caller
   * explicitly requests another size. This is a shared semantic default;
   * adapters translate it to their native image-conditioning controls. */
  async #preserveEditSourceGeometry(params: MediaGenerationParams): Promise<MediaGenerationParams> {
    if (params.operation !== "edit" || params.size !== undefined) return params;
    const source = params.refs?.find((reference) => reference.role === "source");
    if (!source) return params;
    const dimensions = await this.#referenceDimensions(source);
    return dimensions ? { ...params, size: `${dimensions.width}x${dimensions.height}` } : params;
  }

  async #referenceDimensions(ref: MediaGenerationReference): Promise<ImageDimensions | undefined> {
    if ("url" in ref) return dimensionsFromDataUrl(ref.url);
    const artifact = this.#store.getArtifact(ref.artifactId);
    if (!artifact) return undefined;
    const metadataWidth = artifact.metadata.width;
    const metadataHeight = artifact.metadata.height;
    if (typeof metadataWidth === "number" && typeof metadataHeight === "number") {
      const known = validDimensions(metadataWidth, metadataHeight);
      if (known) return known;
    }
    const bytes = await this.#artifacts.read(ref.artifactId);
    return bytes ? imageDimensions(bytes) : undefined;
  }

  get(id: string): MediaJobRecord | undefined {
    return this.#store.getMediaJob(id);
  }

  list(options: { ownerUserId?: string; sessionId?: string; status?: MediaJobStatus; limit?: number } = {}): MediaJobRecord[] {
    return this.#store.listMediaJobs(options);
  }

  listWithLineage(options: { ownerUserId?: string; sessionId?: string; status?: MediaJobStatus; limit?: number } = {}): MediaJobRecord[] {
    const selected = this.list(options);
    const jobs = new Map(selected.map((job) => [job.id, job]));
    for (const job of selected) {
      for (const ancestor of this.lineage(job.id)) {
        if (options.ownerUserId !== undefined && ancestor.createdByUserId !== options.ownerUserId) continue;
        if (options.sessionId !== undefined && ancestor.sessionId !== options.sessionId) continue;
        jobs.set(ancestor.id, ancestor);
      }
    }
    return [...jobs.values()].sort((left, right) => right.enqueuedAt.localeCompare(left.enqueuedAt));
  }

  lineage(id: string): MediaJobRecord[] {
    const lineage: MediaJobRecord[] = [];
    const seen = new Set<string>();
    let current = this.get(id);
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      lineage.unshift(current);
      current = current.sourceJobId ? this.get(current.sourceJobId) : undefined;
    }
    return lineage;
  }

  submitEdit(source: MediaJobRecord, prompt: string, principal?: AuthenticatedPrincipal, promptProvenance?: MediaPromptProvenance, clientRequestId?: string): Promise<MediaJobRecord> {
    if (source.modality !== "image" || source.status !== "completed" || !source.artifactId) {
      throw new TypeError("Only completed image jobs can be edited");
    }
    return this.submit({
      routeId: source.routeId,
      ...(clientRequestId ? { clientRequestId } : {}),
      ...(source.execution?.recipeId ? { recipeId: source.execution.recipeId } : {}),
      sourceJobId: source.id,
      modality: "image",
      params: { operation: "edit", prompt, refs: [{ artifactId: source.artifactId, modality: "image", role: "source" }] },
      ...(promptProvenance ? { promptProvenance } : {}),
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      ...(!principal && source.createdByUserId ? { userId: source.createdByUserId } : {}),
      ...(!principal && source.createdByDeviceId ? { deviceId: source.createdByDeviceId } : {}),
    }, principal);
  }

  submitAnimation(source: MediaJobRecord, prompt: string, principal?: AuthenticatedPrincipal, promptProvenance?: MediaPromptProvenance, clientRequestId?: string): Promise<MediaJobRecord> {
    if (source.modality !== "image" || source.status !== "completed" || !source.artifactId) {
      throw new TypeError("Only completed image jobs can be animated");
    }
    return this.submit({
      routeId: "video",
      ...(clientRequestId ? { clientRequestId } : {}),
      sourceJobId: source.id,
      modality: "video",
      params: { operation: "animate", prompt, refs: [{ artifactId: source.artifactId, modality: "image", role: "source" }] },
      ...(promptProvenance ? { promptProvenance } : {}),
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      ...(!principal && source.createdByUserId ? { userId: source.createdByUserId } : {}),
      ...(!principal && source.createdByDeviceId ? { deviceId: source.createdByDeviceId } : {}),
    }, principal);
  }

  retry(original: MediaJobRecord, principal?: AuthenticatedPrincipal, clientRequestId?: string): Promise<MediaJobRecord> {
    return this.submit({
      routeId: original.routeId,
      ...(clientRequestId ? { clientRequestId } : {}),
      ...(original.execution?.recipeId ? { recipeId: original.execution.recipeId } : {}),
      ...(original.sourceJobId ? { sourceJobId: original.sourceJobId } : {}),
      modality: original.modality,
      params: original.params,
      ...(original.promptProvenance ? { promptProvenance: original.promptProvenance } : {}),
      ...(original.sessionId ? { sessionId: original.sessionId } : {}),
      ...(!principal && original.createdByUserId ? { userId: original.createdByUserId } : {}),
      ...(!principal && original.createdByDeviceId ? { deviceId: original.createdByDeviceId } : {}),
    }, principal);
  }

  eventsAfter(id: string, after: number): MediaJobEventEnvelope[] {
    return this.#store.mediaJobEventsAfter(id, after);
  }

  subscribe(id: string, listener: (event: MediaJobEventEnvelope) => void): () => void {
    const listeners = this.#listeners.get(id) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(id);
    };
  }

  /** Cancel at queue position (removes the queued slot) or in-flight (provider cancel);
   *  the event consumer flips the durable record to `cancelled`. */
  cancel(id: string): boolean {
    const scheduled = this.#active.get(id);
    if (!scheduled) return false;
    scheduled.cancel();
    return true;
  }

  /** Stop admission, cancel provider work, and wait for every terminal event and
   * artifact finalizer before the database or blob repository may close. */
  async shutdown(): Promise<void> {
    if (!this.#accepting) {
      await Promise.allSettled([...this.#admissions]);
      await Promise.allSettled([...this.#consumers.values()]);
      return;
    }
    this.#accepting = false;
    await Promise.allSettled([...this.#admissions]);
    for (const scheduled of this.#active.values()) scheduled.cancel();
    await Promise.allSettled([...this.#consumers.values()]);
  }

  async #consume(id: string, scheduled: ScheduledMediaJob): Promise<void> {
    try {
      for await (const event of scheduled.events) {
        if (event.type === "startup") {
          this.#transition(id, { startupSteps: event.steps }, event);
        } else if (event.type === "started") {
          // The provider job id is the durable restart link: recoverInterruptedMediaJobs
          // marks active jobs interrupted, and the host cancels orphaned provider jobs
          // whose providerJobId survives (design doc §5.3, PR 4).
          const now = new Date().toISOString();
          this.#transition(id, {
            status: "started",
            startedAt: now,
            providerJobId: event.providerJobId,
          }, event);
        } else if (event.type === "progress") {
          const now = new Date().toISOString();
          const current = this.#store.getMediaJob(id);
          this.#transition(id, {
            status: "progressing",
            progress: event.progress,
            ...(!current?.startedAt ? { startedAt: now } : {}),
          }, event);
        } else if (event.type === "completed") {
          try {
            const artifact = await this.#writeArtifact(id, event.result);
            const now = new Date().toISOString();
            const resolution = currentResolutionWithArtifact(this.#store.getMediaJob(id)?.resolution, artifact.metadata);
            this.#transition(id, {
              status: "completed",
              progress: 1,
              artifactId: artifact.id,
              completedAt: now,
              ...(resolution ? { resolution } : {}),
            }, {
              type: "completed",
              result: {
                ...event.result,
                data: { url: `artifact:${artifact.id}` },
              },
            });
            this.#credit(id);
            this.#recordUsage(id, "completed", scheduled.lane);
          } catch (error) {
            this.#fail(id, errorMessage(error), error instanceof ArtifactTooLargeError ? "artifact_too_large" : error instanceof ArtifactQuotaExceededError ? "artifact_quota_exceeded" : undefined, scheduled.lane);
          }
        }
      }
    } catch (error) {
      // The queue slot rejects on failure/cancellation (runMedia throws on both;
      // cancellation surfaces as AbortError), so terminal states arrive here.
      if (isAbortError(error)) {
        const now = new Date().toISOString();
        this.#transition(id, { status: "cancelled", cancelledAt: now }, { type: "cancelled" });
        this.#recordUsage(id, "cancelled", scheduled.lane);
      } else {
        this.#fail(id, errorMessage(error), "generation_failed", scheduled.lane);
      }
    } finally {
      this.#active.delete(id);
    }
  }

  #writeArtifact(id: string, result: MediaGenerationResult): Promise<ArtifactRecord> {
    return (async () => {
      const job = this.#store.getMediaJob(id);
      if (!job) throw new Error(`Media job not found: ${id}`);
      const limit = this.#artifactLimit(job.modality);
      const source = await resolveResultSource(result);
      const mimeType = normalizeMimeType(result.mimeType);
      // The artifact bytes are authoritative when they are available. A few
      // providers report the requested canvas rather than the encoded canvas;
      // decoding the container prevents that metadata from masking an
      // orientation or grid mistake.
      const actualDimensions = mimeType.startsWith("image/") && result.data instanceof Uint8Array
        ? imageDimensions(result.data)
        : validDimensions(result.width ?? 0, result.height ?? 0);
      const extension = extensionFor(mimeType);
      const artifactId = randomUUID();
      const name = `${artifactTimestamp(new Date())}_${artifactId}${extension}`;
      const sourceReference = job.params.refs?.find((reference) => reference.role === "source") ?? job.params.refs?.[0];
      try {
        return await this.#artifacts.create({
          id: artifactId,
          sessionId: job.sessionId ?? this.#syntheticSession(job),
          name,
          mimeType,
          kind: classifyArtifact(mimeType, name),
          createdAt: new Date().toISOString(),
          ...(job.createdByUserId ? { createdByUserId: job.createdByUserId } : {}),
          metadata: {
            modality: job.modality,
            routeId: job.routeId,
            mediaJobId: id,
            operation: job.params.operation ?? "generate",
            ...(job.execution ? {
              recipeId: job.execution.recipeId,
              modelId: job.execution.modelId,
              adapter: job.execution.adapter,
            } : {}),
            ...((job.params.operation === "edit" || job.params.operation === "animate") && sourceReference && "artifactId" in sourceReference
              ? { sourceArtifactId: sourceReference.artifactId }
              : {}),
            ...(actualDimensions
              ? { width: actualDimensions.width, height: actualDimensions.height }
              : {
                  ...(result.width !== undefined ? { width: result.width } : {}),
                  ...(result.height !== undefined ? { height: result.height } : {}),
                }),
            ...(result.durationSeconds !== undefined ? { durationSeconds: result.durationSeconds } : {}),
          },
        }, source, { maxBytes: limit });
      } catch (error) {
        if (error instanceof BlobSizeLimitError) throw new ArtifactTooLargeError(job.modality, error.byteSize, limit);
        throw error;
      }
    })();
  }

  /** Artifacts require a session row (FK). Jobs without one get a dedicated
   *  synthetic session so the artifact stays fetchable and owned by the creator. */
  #syntheticSession(job: MediaJobRecord): string {
    const now = new Date().toISOString();
    this.#store.createSession({
      id: job.id,
      title: `Media generation ${job.modality}`,
      status: "active",
      connectionId: "hosted--local",
      routeId: "default",
      createdAt: now,
      updatedAt: now,
      ...(job.createdByUserId ? { ownerUserId: job.createdByUserId } : {}),
      ...(job.createdByDeviceId ? { ownerDeviceId: job.createdByDeviceId } : {}),
    });
    return job.id;
  }

  #artifactLimit(modality: MediaModality): number {
    const configured = this.#store.getSetting<Partial<Record<MediaModality, number>> | undefined>("mediaArtifactLimits");
    return configured?.[modality] ?? DEFAULT_ARTIFACT_LIMITS[modality];
  }

  #credit(id: string): void {
    const job = this.#store.getMediaJob(id);
    if (!job?.createdByUserId || job.creditCostCents === undefined) return;
    this.#store.appendMediaCredit({
      id: randomUUID(),
      userId: job.createdByUserId,
      jobId: id,
      modality: job.modality,
      costCents: job.creditCostCents,
      createdAt: new Date().toISOString(),
    });
  }

  /** Terminal failure: `errorCode` carries the machine-readable code
   *  (e.g. `artifact_too_large`, design doc §5.11) and the failed event keeps
   *  the human-readable message. */
  #fail(id: string, message: string, errorCode = "generation_failed", lane?: ScheduledMediaJob["lane"]): void {
    const now = new Date().toISOString();
    this.#transition(id, { status: "failed", errorCode, completedAt: now }, { type: "failed", error: message });
    this.#recordUsage(id, "failed", lane, errorCode);
  }

  #recordUsage(id: string, status: RequestUsageRecord["status"], lane?: ScheduledMediaJob["lane"], errorCode?: string): void {
    const job = this.#store.getMediaJob(id);
    if (!job) return;
    let recipe: Recipe | undefined;
    try {
      recipe = job.execution?.recipeId
        ? this.#routes.resolveRecipe(job.execution.recipeId)
        : this.#routes.resolve(job.routeId).recipe;
    } catch { /* A removed route or recipe must not erase terminal accounting. */ }
    const finishedAt = job.completedAt ?? job.cancelledAt ?? new Date().toISOString();
    const enqueued = Date.parse(job.enqueuedAt);
    const started = job.startedAt ? Date.parse(job.startedAt) : undefined;
    const finished = Date.parse(finishedAt);
    try { this.#store.recordRequestUsage({
      id: job.id,
      kind: job.modality,
      status,
      routeId: job.routeId,
      ...(recipe ? { recipeId: recipe.id, playbookId: recipe.playbookId, adapter: recipe.adapter, modelId: recipe.modelId } : {}),
      ...(job.createdByUserId ? { ownerUserId: job.createdByUserId } : {}),
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      executionLane: lane ?? "gpu",
      enqueuedAt: job.enqueuedAt,
      ...(job.startedAt ? { startedAt: job.startedAt } : {}),
      completedAt: finishedAt,
      ...(started === undefined ? {} : { queueWaitMs: Math.max(0, started - enqueued) }),
      ...(Number.isFinite(finished) ? { durationMs: Math.max(0, finished - (started ?? enqueued)) } : {}),
      ...(job.creditCostCents !== undefined ? { creditCostCents: job.creditCostCents } : {}),
      ...(errorCode ? { errorCode } : {}),
      metadata: { ...job.params },
    }); } catch { /* Usage accounting is fail-open and never changes job outcome. */ }
  }

  #transition(id: string, patch: Partial<Omit<MediaJobRecord, "id" | "enqueuedAt">>, event: MediaJobEvent): void {
    const envelope = this.#store.withImmediateTransaction(() => {
      this.#store.updateMediaJob(id, patch);
      return this.#store.appendMediaJobEvent(id, event, new Date().toISOString());
    });
    for (const listener of this.#listeners.get(id) ?? []) listener(envelope);
  }
}

function mediaResolutionMode(params: MediaGenerationParams): MediaResolutionMode {
  if (params.size !== undefined) return "explicit";
  if ((params.operation === "edit" || params.operation === "animate") && params.refs?.some((ref) => ref.role === "source")) {
    return "source";
  }
  return "route-default";
}

function currentResolutionWithArtifact(
  resolution: MediaResolutionTrace | undefined,
  metadata: ArtifactRecord["metadata"],
): MediaResolutionTrace | undefined {
  if (!resolution) return undefined;
  const width = metadata.width;
  const height = metadata.height;
  if (typeof width !== "number" || typeof height !== "number") return resolution;
  const actual = validDimensions(width, height);
  return actual ? { ...resolution, actual } : resolution;
}

/** Honor a recipe's advertised generation ceiling at the queue boundary. Agent
 * tools are intentionally provider-agnostic and may request a generic 1080p
 * render; the selected local recipe remains the source of truth. */
function constrainMediaParams(params: MediaGenerationParams, recipe: Recipe): MediaGenerationParams {
  const limits = recipe.capabilities.modalities?.limits;
  const next: MediaGenerationParams = { ...params };
  const defaults = isRecord(recipe.configuration.defaults) ? recipe.configuration.defaults : undefined;
  const defaultSize = typeof defaults?.resolution === "string" ? defaults.resolution : undefined;
  if (next.size === undefined && defaultSize !== undefined) next.size = defaultSize;
  if (limits && typeof limits.maxDurationSeconds === "number" && typeof next.durationSeconds === "number") {
    next.durationSeconds = Math.min(next.durationSeconds, limits.maxDurationSeconds);
  }
  if (limits && typeof limits.maxFps === "number" && typeof next.fps === "number") {
    next.fps = Math.min(next.fps, limits.maxFps);
  }
  if (typeof next.size === "string") {
    const grid = typeof recipe.configuration.sizeGrid === "number" ? recipe.configuration.sizeGrid : undefined;
    const constrained = constrainResolution(next.size, limits ? parseResolution(limits.maxResolution) : undefined, grid);
    if (constrained !== undefined) next.size = constrained;
  }
  return next;
}

/**
 * Fits a requested resolution inside the recipe's maximum box, then snaps it
 * to the model's spatial grid. The box is orientation-agnostic — the two
 * numbers are the longest and shortest allowed side — so landscape AND
 * portrait 720p both fit "1280x720". The configured grid (32 pixels for
 * Qwen/H3)
 * keeps latent dims integral: without it a request like "1920x1080"
 * would reach the model off-grid and fail mid-job.
 */
function constrainResolution(
  size: string,
  maximum: { width: number; height: number } | undefined,
  grid: number | undefined,
): string | undefined {
  const requested = parseResolution(size);
  if (!requested) return size;
  let { width, height } = requested;
  if (maximum) {
    const maxLong = Math.max(maximum.width, maximum.height);
    const maxShort = Math.min(maximum.width, maximum.height);
    const long = Math.max(width, height);
    const short = Math.min(width, height);
    if (long > maxLong || short > maxShort) {
      const scale = Math.min(maxLong / long, maxShort / short);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }
  }
  if (grid && grid > 0) {
    width = Math.max(grid, Math.round(width / grid) * grid);
    height = Math.max(grid, Math.round(height / grid) * grid);
    if (maximum) {
      const maxLong = Math.max(maximum.width, maximum.height);
      const maxShort = Math.min(maximum.width, maximum.height);
      const snappedLong = Math.max(width, height);
      const snappedShort = Math.min(width, height);
      if (snappedLong > maxLong || snappedShort > maxShort) {
        const scale = Math.min(maxLong / snappedLong, maxShort / snappedShort);
        width = Math.max(grid, Math.floor((width * scale) / grid) * grid);
        height = Math.max(grid, Math.floor((height * scale) / grid) * grid);
      }
    }
  }
  return `${width}x${height}`;
}

function parseResolution(value: string | undefined): { width: number; height: number } | undefined {
  if (!value) return undefined;
  const match = /^(\d+)[xX](\d+)$/.exec(value.trim());
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
    ? { width, height }
    : undefined;
}

function fitAspectRatio(source: ImageDimensions, canvas: ImageDimensions, grid: number): string {
  const long = Math.max(canvas.width, canvas.height);
  const short = Math.min(canvas.width, canvas.height);
  const target = source.width === source.height
    ? { width: short, height: short }
    : source.width > source.height
      ? { width: long, height: short }
      : { width: short, height: long };
  const scale = Math.min(target.width / source.width, target.height / source.height);
  const snap = (value: number, maximum: number): number => {
    const gridMaximum = Math.max(grid, Math.floor(maximum / grid) * grid);
    return Math.min(gridMaximum, Math.max(grid, Math.round(value / grid) * grid));
  };
  return `${snap(source.width * scale, target.width)}x${snap(source.height * scale, target.height)}`;
}

function dimensionsFromDataUrl(url: string): ImageDimensions | undefined {
  if (!url.startsWith("data:image/")) return undefined;
  const comma = url.indexOf(",");
  if (comma < 0) return undefined;
  try {
    const header = url.slice(0, comma);
    const payload = url.slice(comma + 1);
    const bytes = header.includes(";base64") ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload));
    return imageDimensions(bytes);
  } catch {
    return undefined;
  }
}

function validDimensions(width: number, height: number): ImageDimensions | undefined {
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 ? { width, height } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The submit-time credit cost for a recipe's job, from `configuration.costCentsPerJob`
 *  (cents). Undefined when the recipe declares no per-job cost (free/local routes). */
export function creditCostCentsFor(recipe: Recipe): number | undefined {
  const value = recipe.configuration.costCentsPerJob;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

async function resolveResultSource(result: MediaGenerationResult): Promise<BlobSource> {
  if (result.data instanceof Uint8Array) return result.data;
  const response = await fetch(result.data.url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Failed to download media result (HTTP ${response.status})`);
  if (!response.body) throw new Error("Media result has no response body");
  return Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
}

function extensionFor(mimeType: string): string {
  const table: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/ogg": ".ogv",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/webm": ".weba",
  };
  return table[mimeType] ?? `.${mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") ?? "bin"}`.slice(0, MAX_ARTIFACT_NAME_LENGTH);
}

function mediaModalityForArtifact(artifact: ArtifactRecord): MediaModality | undefined {
  if (artifact.kind === "image" || artifact.mimeType.startsWith("image/")) return "image";
  if (artifact.kind === "video" || artifact.mimeType.startsWith("video/")) return "video";
  if (artifact.kind === "audio" || artifact.mimeType.startsWith("audio/")) return "audio";
  return undefined;
}

function mediaModalityForUrl(value: string): MediaModality | undefined {
  const dataType = /^data:(image|video|audio)\//i.exec(value)?.[1]?.toLowerCase();
  if (dataType === "image" || dataType === "video" || dataType === "audio") return dataType;
  try {
    const extension = new URL(value).pathname.split(".").pop()?.toLowerCase();
    if (["png", "jpg", "jpeg", "webp", "gif", "avif"].includes(extension ?? "")) return "image";
    if (["mp4", "webm", "mov", "mkv", "avi", "ogv"].includes(extension ?? "")) return "video";
    if (["wav", "mp3", "flac", "ogg", "m4a", "aac"].includes(extension ?? "")) return "audio";
  } catch {
    // The adapter will report an invalid URL after the domain boundary has
    // required an explicit modality for ambiguous references.
  }
  return undefined;
}

function artifactTimestamp(value: Date): string {
  return value.toISOString().replace("T", "_").replaceAll(":", "-").replace(".", "-");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
