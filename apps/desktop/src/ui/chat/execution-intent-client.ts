import { DEFAULT_EXECUTION_RESIDENCY_POLICY } from "@fitz/protocol";
import type { ExecutionIntentPriority, ExecutionIntentRecord, ExecutionIntentSource } from "@fitz/protocol";

type Json = Record<string, unknown>;

export interface ExecutionIntentClientOptions {
  api: (path: string, method?: string, body?: unknown) => Promise<Json>;
  sessionId: () => string | undefined;
  source?: ExecutionIntentSource;
}

export interface ForegroundIntentSpec {
  type: string;
  payload: Readonly<Record<string, unknown>>;
  priority?: ExecutionIntentPriority;
  ttlMs?: number;
}

interface ActiveIntent {
  id: string;
  fingerprint: string;
  declaration: Promise<void>;
}

/** Desktop-side intent facade. The composer only supplies semantic changes;
 * this class owns idempotent declaration and release/adoption bookkeeping
 * without knowing anything about model engines. */
export class ExecutionIntentClient {
  readonly #options: ExecutionIntentClientOptions;
  readonly #declarations = new Map<string, Promise<void>>();
  #active: ActiveIntent | undefined;

  constructor(options: ExecutionIntentClientOptions) {
    this.#options = options;
  }

  get activeId(): string | undefined { return this.#active?.id; }

  /** A review card owns this reservation now; the next composer draft must
   * get its own identity. Keep the declaration available to the card. */
  detach(id: string | undefined): void {
    if (id && this.#active?.id === id) this.#active = undefined;
  }

  setForeground(spec: ForegroundIntentSpec | undefined): string | undefined {
    if (!spec) {
      const previous = this.#active;
      this.#active = undefined;
      if (previous) void this.release(previous.id);
      return undefined;
    }
    const normalized = normalizeSpec(spec);
    const id = this.#active?.fingerprint === normalized.fingerprint
      ? this.#active.id
      : crypto.randomUUID();
    if (this.#active && this.#active.id !== id) void this.release(this.#active.id);
    if (this.#active?.id === id) return id;
    const declaration = this.#declare(id, normalized.spec);
    this.#active = { id, fingerprint: normalized.fingerprint, declaration };
    this.#declarations.set(id, declaration);
    void declaration.finally(() => this.#declarations.delete(id));
    return id;
  }

  scheduleChat(prompt: string, routeId: string): void {
    // A bare media command is normalized by Composer only on submit, so it
    // still arrives here as text while the user is typing. Never prewarm the
    // chat route for a command that is about to open the media flow.
    if (/^\/(?:video|audio|image)(?=\s|$)/i.test(prompt.trimStart())) {
      this.cancelPendingPreparation();
      if (this.#active?.fingerprint.startsWith(`${DEFAULT_EXECUTION_RESIDENCY_POLICY.speculativeChat.intentType}\0`)) this.setForeground(undefined);
      return;
    }
    if (!prompt.trim()) {
      this.cancelPendingPreparation();
      if (this.#active?.fingerprint.startsWith(`${DEFAULT_EXECUTION_RESIDENCY_POLICY.speculativeChat.intentType}\0`)) this.setForeground(undefined);
      return;
    }
    if (this.#active && !this.#active.fingerprint.startsWith(`${DEFAULT_EXECUTION_RESIDENCY_POLICY.speculativeChat.intentType}\0`)) return;
    const rule = DEFAULT_EXECUTION_RESIDENCY_POLICY.speculativeChat;
    const fingerprint = `${rule.intentType}\0${JSON.stringify({ routeId })}\0${rule.priority}`;
    if (this.#active?.fingerprint === fingerprint) return;
    this.setForeground({ type: rule.intentType, payload: { routeId }, priority: rule.priority });
  }

  cancelPendingPreparation(): void {
    // Kept as a semantic cancellation hook for callers that do not need to
    // know whether declaration is immediate or debounced in the future.
  }

  /** Wait only until the host has admitted the declaration, not until model
   * loading completes. Actual jobs still own the bounded queue wait. */
  async waitForDeclaration(id: string | undefined): Promise<void> {
    if (!id) return;
    await this.#declarations.get(id);
  }

  /** Mark an intent as consumed by an admitted job without sending DELETE;
   * the host reservation is now owned by the job's lifecycle. */
  retire(id: string | undefined): void {
    if (!id) return;
    if (this.#active?.id === id) this.#active = undefined;
    this.#declarations.delete(id);
  }

  async release(id: string | undefined): Promise<void> {
    if (!id) return;
    // Serialize DELETE after an in-flight declaration. Otherwise a fast
    // semantic change (for example chat text → /image) can delete before the
    // POST arrives and leave the old preparation running on the host.
    const declaration = this.#declarations.get(id);
    if (this.#active?.id === id) this.#active = undefined;
    this.#declarations.delete(id);
    try { await declaration; } catch { /* the declaration may have failed before reaching the host */ }
    try { await this.#options.api(`/api/v1/intents/${encodeURIComponent(id)}`, "DELETE"); }
    catch { /* Intent cleanup is best-effort; the host reservation has a TTL. */ }
  }

  reset(): void {
    this.cancelPendingPreparation();
    const previous = this.#active;
    this.#active = undefined;
    if (previous) void this.release(previous.id);
  }

  async #declare(id: string, spec: ForegroundIntentSpec): Promise<void> {
    try {
      await this.#options.api("/api/v1/intents", "POST", {
        id,
        type: spec.type,
        payload: spec.payload,
        source: this.#options.source ?? "composer",
        priority: spec.priority ?? "foreground",
        ...(this.#options.sessionId() ? { sessionId: this.#options.sessionId() } : {}),
        ...(spec.ttlMs !== undefined ? { ttlMs: spec.ttlMs } : {}),
      });
    } catch {
      if (this.#active?.id === id) this.#active = undefined;
    }
  }
}

function normalizeSpec(spec: ForegroundIntentSpec): { spec: ForegroundIntentSpec; fingerprint: string } {
  return { spec, fingerprint: `${spec.type}\0${JSON.stringify(spec.payload)}\0${spec.priority ?? "foreground"}` };
}

export type { ExecutionIntentRecord };
