import { randomUUID } from "node:crypto";
import type {
  ExecutionIntentPriority,
  ExecutionResidencyPolicy,
  ExecutionResidencyPolicyOverrides,
  ExecutionIntentRecord,
  ExecutionIntentRequest,
} from "@fitz/protocol";
import { intentResidencyRule, resolveExecutionResidencyPolicy } from "@fitz/protocol";
import type { InferenceScheduler, LifecycleManager, ResolvedRoute, RouteResolver, ScheduledReservation } from "@fitz/inference-core";

interface StoredIntent extends ExecutionIntentRecord {
  ttlMs: number;
  fingerprint: string;
  /** Internal lifecycle capability; never returned by the HTTP control plane. */
  reservationId?: string;
}

interface IntentDeclaration extends ExecutionIntentRequest {
  ownerUserId?: string;
}

interface IntentPlan {
  routeId: string;
  recipeId: string;
  local: boolean;
}

interface PreparationTask {
  controller: AbortController;
  scheduled?: ScheduledReservation;
  /** Resolves when preparation has either produced a reservation or failed. */
  ready: Promise<string | undefined>;
  resolveReady: (reservationId?: string) => void;
}

export interface ExecutionIntentManagerOptions {
  scheduler: InferenceScheduler;
  lifecycle: LifecycleManager;
  /** Resolve public chat roles and media routes in the caller's ownership scope. */
  resolveRoute?: (routeId: string, ownerUserId?: string) => ResolvedRoute;
  /** Legacy/default resolver for embedders that have no owner-scoped routes. */
  routes?: RouteResolver;
  /** Central semantic residency policy shared with lifecycle and desktop. */
  residencyPolicy?: ExecutionResidencyPolicyOverrides;
}

/**
 * Host-owned control plane for short-lived execution intents. It is the only
 * layer allowed to turn a semantic declaration into a resource reservation.
 * Domain jobs adopt the reservation by id; the model lifecycle remains
 * unaware of composer commands and engine names.
 */
export class ExecutionIntentManager {
  readonly #scheduler: InferenceScheduler;
  readonly #lifecycle: LifecycleManager;
  readonly #resolveRoute: (routeId: string, ownerUserId?: string) => ResolvedRoute;
  readonly #residencyPolicy: ExecutionResidencyPolicy;
  readonly #intents = new Map<string, StoredIntent>();
  readonly #preparations = new Map<string, PreparationTask>();

  constructor(options: ExecutionIntentManagerOptions) {
    this.#scheduler = options.scheduler;
    this.#lifecycle = options.lifecycle;
    this.#residencyPolicy = resolveExecutionResidencyPolicy(options.residencyPolicy);
    if (options.resolveRoute) this.#resolveRoute = options.resolveRoute;
    else if (options.routes) this.#resolveRoute = (routeId) => options.routes!.resolve(routeId);
    else throw new TypeError("ExecutionIntentManager requires a route resolver");
  }

  async declare(input: IntentDeclaration): Promise<ExecutionIntentRecord> {
    const normalized = normalizeDeclaration(input);
    const rule = intentResidencyRule(this.#residencyPolicy, normalized.type);
    const existing = this.#intents.get(normalized.id);
    if (existing) {
      if (existing.fingerprint !== fingerprint(normalized)) throw new TypeError("Execution intent id is already in use");
      return copyIntent(existing);
    }
    const now = new Date().toISOString();
    const stored: StoredIntent = {
      id: normalized.id,
      type: normalized.type,
      payload: normalized.payload ?? {},
      source: normalized.source ?? rule.source,
      priority: normalized.priority ?? rule.priority,
      status: "declared",
      ...(normalized.sessionId ? { sessionId: normalized.sessionId } : {}),
      ...(normalized.ownerUserId ? { ownerUserId: normalized.ownerUserId } : {}),
      declaredAt: now,
      updatedAt: now,
      ttlMs: clampTtl(normalized.ttlMs, rule.ttlMs, this.#residencyPolicy),
      fingerprint: fingerprint(normalized),
    };
    this.#intents.set(stored.id, stored);
    void this.#prepare(stored.id);
    return copyIntent(stored);
  }

  get(id: string): ExecutionIntentRecord | undefined {
    const intent = this.#intents.get(id);
    if (intent) this.#refresh(intent);
    return intent ? copyIntent(intent) : undefined;
  }

  getPriority(id: string): ExecutionIntentPriority | undefined {
    const intent = this.#intents.get(id);
    if (!intent) return undefined;
    this.#refresh(intent);
    return intent.priority;
  }

  list(ownerUserId?: string): ExecutionIntentRecord[] {
    return [...this.#intents.values()]
      .map((intent) => { this.#refresh(intent); return intent; })
      .filter((intent) => ownerUserId === undefined || intent.ownerUserId === undefined || intent.ownerUserId === ownerUserId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(copyIntent);
  }

  async update(id: string, patch: Pick<ExecutionIntentRequest, "type" | "payload" | "ttlMs">): Promise<ExecutionIntentRecord> {
    const existing = this.#intents.get(id);
    if (!existing) throw new Error("Execution intent not found");
    await this.#releasePreparation(existing);
    const nextType = patch.type ?? existing.type;
    const nextRule = intentResidencyRule(this.#residencyPolicy, nextType);
    const normalized = normalizeDeclaration({
      id,
      type: nextType,
      payload: patch.payload ?? existing.payload,
      ...(existing.sessionId ? { sessionId: existing.sessionId } : {}),
      source: nextType === existing.type ? existing.source : nextRule.source,
      priority: nextType === existing.type ? existing.priority : nextRule.priority,
      ...(patch.ttlMs !== undefined || nextType === existing.type
        ? { ttlMs: patch.ttlMs ?? existing.ttlMs }
        : {}),
      ...(existing.ownerUserId ? { ownerUserId: existing.ownerUserId } : {}),
    });
    const now = new Date().toISOString();
    const replacement: StoredIntent = {
      ...existing,
      type: normalized.type,
      payload: normalized.payload ?? {},
      status: "declared",
      updatedAt: now,
      ttlMs: clampTtl(normalized.ttlMs, nextRule.ttlMs, this.#residencyPolicy),
      fingerprint: fingerprint(normalized),
    };
    delete replacement.routeId;
    delete replacement.recipeId;
    delete replacement.requestId;
    delete replacement.reservationId;
    delete replacement.expiresAt;
    delete replacement.error;
    delete replacement.preparingAt;
    delete replacement.readyAt;
    delete replacement.adoptedAt;
    this.#intents.set(id, replacement);
    void this.#prepare(id);
    return copyIntent(replacement);
  }

  /** Mark a declaration as owned by a real job and return its live reservation. */
  async adopt(id: string, routeId?: string, recipeId?: string, ownerUserId?: string): Promise<string | undefined> {
    const intent = this.#intents.get(id);
    if (intent) this.#refresh(intent);
    if (!intent || terminalIntent(intent.status)) return undefined;
    if (intent.ownerUserId && ownerUserId && intent.ownerUserId !== ownerUserId) return undefined;
    if (routeId && intent.routeId && routeId !== intent.routeId) return undefined;
    if (recipeId && intent.recipeId && recipeId !== intent.recipeId) return undefined;
    intent.status = "adopted";
    intent.adoptedAt = new Date().toISOString();
    intent.updatedAt = intent.adoptedAt;
    if (intent.reservationId) {
      if (this.#lifecycle.hasReservation(intent.reservationId)) return intent.reservationId;
      delete intent.reservationId;
      delete intent.expiresAt;
      return undefined;
    }

    // The declaration can be adopted while its warm job is still queued or
    // loading. Wait for that same preparation rather than letting the real
    // job race ahead with no token and leave an orphaned reservation behind.
    const preparation = this.#preparations.get(id);
    if (!preparation) return undefined;
    await preparation.ready;
    const current = this.#intents.get(id);
    if (!current || current !== intent || current.status === "cancelled" || current.status === "expired" || current.status === "failed") return undefined;
    if (!current.reservationId || !this.#lifecycle.hasReservation(current.reservationId)) return undefined;
    return current.reservationId;
  }

  async release(id: string): Promise<boolean> {
    const intent = this.#intents.get(id);
    if (!intent) return false;
    const restoreDefault = this.#isLocalMediaIntent(intent);
    await this.#releasePreparation(intent);
    intent.status = "cancelled";
    intent.updatedAt = new Date().toISOString();
    delete intent.expiresAt;
    delete intent.requestId;
    delete intent.reservationId;
    if (restoreDefault) void this.restoreDefaultIfSafe();
    return true;
  }

  /** Rewarm the pinned Default after media cancellation/eviction unless a
   * newer committed intent or an active lease still owns the local runtime. */
  async restoreDefaultIfSafe(): Promise<void> {
    if (this.#hasCommittedIntent()) return;
    if (this.#lifecycle.snapshot().activeLeases > 0) return;
    const scheduled = (() => {
      try {
        return this.#scheduler.enqueuePinnedRestore(undefined, {
          label: "Restore Default after media residency",
          priority: "foreground",
        });
      } catch {
        return undefined;
      }
    })();
    if (!scheduled) return;
    try { await scheduled.result; } catch { /* next request can retry the warm */ }
  }

  async close(): Promise<void> {
    await Promise.all([...this.#intents.keys()].map((id) => this.release(id)));
    this.#intents.clear();
  }

  #resolvePlan(intent: StoredIntent): IntentPlan | undefined {
    if (intent.type !== "chat.generate" && intent.type !== "media.generate") return undefined;
    const routeHint = stringValue(intent.payload.routeId);
    const modality = stringValue(intent.payload.modality);
    const routeId = routeHint ?? (intent.type === "media.generate" ? modality : "default");
    if (!routeId) throw new TypeError("Media intents require a modality or routeId");
    const resolved = this.#resolveRoute(routeId, intent.ownerUserId);
    if (intent.type === "media.generate" && modality && resolved.route.kind !== modality) {
      throw new TypeError(`Route ${routeId} does not match media modality ${modality ?? "unknown"}`);
    }
    const adapter = this.#lifecycle.adapters.get(resolved.recipe.adapter);
    return {
      routeId: resolved.route.id,
      recipeId: resolved.recipe.id,
      local: (adapter.executionLocation?.(resolved.recipe) ?? "local") === "local",
    };
  }

  async #prepare(id: string): Promise<void> {
    const intent = this.#intents.get(id);
    if (!intent || terminalIntent(intent.status)) return;
    let task: PreparationTask | undefined;
    try {
      const plan = this.#resolvePlan(intent);
      if (!plan || !plan.local) {
        intent.status = "not_required";
        intent.updatedAt = new Date().toISOString();
        if (plan) {
          intent.routeId = plan.routeId;
          intent.recipeId = plan.recipeId;
        }
        return;
      }
      intent.routeId = plan.routeId;
      intent.recipeId = plan.recipeId;
      // Publish the preparation handle before any asynchronous telemetry read;
      // a submitter may adopt immediately after declaration and must join this
      // same preparation rather than observing a false cold path.
      intent.status = "queued";
      intent.updatedAt = new Date().toISOString();
      const controller = new AbortController();
      let resolveReady!: (reservationId?: string) => void;
      const ready = new Promise<string | undefined>((resolve) => { resolveReady = resolve; });
      task = { controller, ready, resolveReady };
      this.#preparations.set(id, task);
      if (intent.priority === "background" && this.#residencyPolicy.pressure.cancelBackgroundPrewarming) {
        const pressure = await this.#lifecycle.resourcePressure();
        if (pressure === "critical") {
          this.#scheduler.cancelBackgroundWarmups();
          intent.status = "not_required";
          intent.updatedAt = new Date().toISOString();
          task.resolveReady();
          return;
        }
      }
      const scheduled = this.#scheduler.enqueueReservation(plan.routeId, controller.signal, {
        ttlMs: intent.ttlMs,
        context: {
          ...(intent.ownerUserId ? { ownerUserId: intent.ownerUserId } : {}),
          ...(intent.sessionId ? { sessionId: intent.sessionId } : {}),
          intentId: intent.id,
          priority: intent.priority,
          label: `Prepare ${intent.type}`,
        },
      });
      task.scheduled = scheduled;
      intent.requestId = scheduled.requestId;
      intent.status = (intent.status as string) === "adopted" ? "adopted" : "preparing";
      intent.preparingAt = new Date().toISOString();
      intent.updatedAt = intent.preparingAt;
      const reservation = await scheduled.result;
      const current = this.#intents.get(id);
      if (!current || current !== intent || current.status === "cancelled" || current.status === "expired") {
        await this.#lifecycle.releaseReservation(reservation.id);
        task.resolveReady();
        return;
      }
      current.reservationId = reservation.id;
      current.expiresAt = reservation.expiresAt;
      current.status = current.status === "adopted" ? "adopted" : "ready";
      current.readyAt = new Date().toISOString();
      current.updatedAt = current.readyAt;
      task.resolveReady(reservation.id);
    } catch (error) {
      const current = this.#intents.get(id);
      // An update replaces the stored object while an older preparation is
      // unwinding. Never let that stale task mark the replacement failed.
      if (!current || current !== intent || current.status === "cancelled") return;
      current.status = isAbortError(error) ? "cancelled" : "failed";
      current.error = errorMessage(error);
      current.updatedAt = new Date().toISOString();
      task?.resolveReady();
    } finally {
      if (task && this.#preparations.get(id) === task) this.#preparations.delete(id);
    }
  }

  async #releasePreparation(intent: StoredIntent): Promise<void> {
    const task = this.#preparations.get(intent.id);
    task?.controller.abort();
    task?.scheduled?.cancel();
    task?.resolveReady();
    this.#preparations.delete(intent.id);
    if (intent.reservationId) await this.#lifecycle.releaseReservation(intent.reservationId);
    delete intent.reservationId;
  }

  #refresh(intent: StoredIntent): void {
    if (intent.status !== "ready" || !intent.reservationId) return;
    if (this.#lifecycle.hasReservation(intent.reservationId)) return;
    intent.status = "expired";
    intent.updatedAt = new Date().toISOString();
    delete intent.reservationId;
    delete intent.expiresAt;
    if (this.#isLocalMediaIntent(intent)) void this.restoreDefaultIfSafe();
  }

  #hasCommittedIntent(excludeId?: string): boolean {
    return [...this.#intents.values()].some((intent) => {
      if (intent.id === excludeId || intent.priority !== "committed" || terminalIntent(intent.status)) return false;
      // An adopted intent without a live reservation is no longer queued or
      // committed work; the domain job is either complete or already handling
      // its own terminal lifecycle action. A live reservation still protects
      // the pending job from Default recovery.
      if (intent.status === "ready" || intent.status === "adopted") {
        return Boolean(intent.reservationId && this.#lifecycle.hasReservation(intent.reservationId));
      }
      return true;
    });
  }

  #isLocalMediaIntent(intent: StoredIntent): boolean {
    if (intent.type !== "media.generate") return false;
    try {
      const plan = this.#resolvePlan(intent);
      return Boolean(plan?.local);
    } catch {
      return false;
    }
  }
}

function normalizeDeclaration(input: IntentDeclaration): IntentDeclaration {
  const id = input.id.trim();
  const type = input.type.trim();
  if (!id || id.length > 128) throw new TypeError("Execution intent id is invalid");
  if (!type || type.length > 128) throw new TypeError("Execution intent type is invalid");
  if (input.payload !== undefined && (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload))) throw new TypeError("Execution intent payload must be an object");
  return { ...input, id, type, ...(input.payload ? { payload: input.payload } : {}) };
}

function fingerprint(input: Pick<IntentDeclaration, "type" | "payload" | "sessionId" | "source" | "priority">): string {
  return JSON.stringify([input.type, input.payload ?? {}, input.sessionId ?? "", input.source ?? "composer", input.priority ?? "foreground"]);
}

function copyIntent(intent: StoredIntent): ExecutionIntentRecord {
  const { ttlMs: _ttlMs, fingerprint: _fingerprint, reservationId: _reservationId, ...publicIntent } = intent;
  return structuredClone(publicIntent);
}

function clampTtl(value: number | undefined, fallback: number, policy: ExecutionResidencyPolicy): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(policy.intents.maxTtlMs, Math.max(policy.intents.minTtlMs, Math.floor(value)));
}

function terminalIntent(status: ExecutionIntentRecord["status"]): boolean {
  return status === "cancelled" || status === "expired" || status === "failed" || status === "not_required";
}

function stringValue(value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : "";
  return text || undefined;
}

function isAbortError(error: unknown): boolean { return error instanceof Error && error.name === "AbortError"; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
