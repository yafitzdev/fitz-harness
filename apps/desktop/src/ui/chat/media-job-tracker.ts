import { isTerminalMediaJobStatus, type EngineStartupStep } from "@fitz/protocol";

type Json = Record<string, any>;

export interface MediaJobSummary extends Json {
  id: string;
  sessionId?: string;
  modality: "image" | "audio" | "video";
  status: string;
  artifactId?: string;
  errorCode?: string;
  /** 0..1 diffusion progress reported by the engine (persisted on the job). */
  progress?: number;
  startupSteps?: EngineStartupStep[];
}

export interface MediaJobTrackerOptions {
  api: (path: string, method?: string, body?: unknown) => Promise<Json>;
  onTerminal: (job: MediaJobSummary, failure?: string) => void | Promise<void>;
  /** Fired whenever the set of active (non-terminal) watched jobs changes. */
  onActiveChange?: () => void;
  /** Fired while a watched job is queued/started/progressing so the job card can re-render its status bar. */
  onProgress?: (job: MediaJobSummary) => void;
  /** A transport/result-delivery problem is not a terminal generation failure. */
  onConnectionChange?: (jobId: string, message?: string) => void;
  pollIntervalMs?: number;
}

/**
 * Follows Fitz media jobs after the agent's non-blocking generation tool exits.
 * Agent runs and media jobs use separate queues, so the chat stream can finish
 * minutes before the generated artifact exists. This tracker bridges that gap.
 */
export class MediaJobTracker {
  readonly #options: MediaJobTrackerOptions;
  readonly #watched = new Map<string, number>();
  readonly #state = new Map<string, { status: string; progress?: number; startupKey?: string }>();
  readonly #activeOrder: string[] = [];
  readonly #delays = new Set<() => void>();
  #generation = 0;

  constructor(options: MediaJobTrackerOptions) { this.#options = options; }

  /** True while any watched job is queued, started, or progressing. */
  get active(): boolean { return this.#activeOrder.length > 0; }

  /** The most recently watched non-terminal job; the one a stop button should cancel. */
  get activeJobId(): string | undefined { return this.#activeOrder[this.#activeOrder.length - 1]; }

  reset(): void {
    this.#generation += 1;
    for (const finish of this.#delays) finish();
    this.#watched.clear();
    this.#state.clear();
    this.#activeOrder.length = 0;
    this.#options.onActiveChange?.();
  }

  /** Cancels the most recently watched active job (POST /cancel on the host). */
  async cancelActive(): Promise<boolean> {
    const jobId = this.activeJobId;
    if (!jobId) return false;
    await this.#options.api(`/api/v1/media/jobs/${encodeURIComponent(jobId)}/cancel`, "POST");
    return true;
  }

  watch(jobId: string): void {
    if (!jobId || this.#watched.has(jobId)) return;
    const generation = this.#generation;
    this.#watched.set(jobId, generation);
    this.#state.set(jobId, { status: "queued" });
    this.#activeOrder.push(jobId);
    this.#options.onActiveChange?.();
    void this.#follow(jobId, generation);
  }

  async failureMessage(jobId: string, fallback: string): Promise<string> {
    try {
      const response = await this.#options.api(`/api/v1/media/jobs/${encodeURIComponent(jobId)}/events?after=0`);
      const events = Array.isArray(response.data) ? response.data : [];
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]?.event;
        if (event?.type === "failed" && typeof event.error === "string" && event.error) return event.error;
      }
    } catch { /* The durable job state is still enough to show a useful fallback. */ }
    return fallback;
  }

  async #follow(jobId: string, generation: number): Promise<void> {
    let failures = 0;
    try {
      while (generation === this.#generation && this.#watched.get(jobId) === generation) {
        try {
          const response = await this.#options.api(`/api/v1/media/jobs/${encodeURIComponent(jobId)}`);
          if (generation !== this.#generation || this.#watched.get(jobId) !== generation) return;
          const job = response.data as MediaJobSummary;
          if (!job || job.id !== jobId || !["image", "video", "audio"].includes(job.modality)
            || !["queued", "started", "progressing", "completed", "failed", "cancelled", "interrupted"].includes(job.status)) {
            throw new Error("The host returned an invalid media job status");
          }
          if (isTerminalMediaJobStatus(String(job.status))) {
            const failure = job.status === "completed"
              ? undefined
              : await this.failureMessage(job.id, job.errorCode ?? `Media generation ${job.status}`);
            if (generation === this.#generation) await this.#options.onTerminal(job, failure);
            if (generation === this.#generation) {
              this.#options.onConnectionChange?.(jobId);
              this.#forget(jobId);
            }
            return;
          }
          this.#observe(job);
          if (failures) this.#options.onConnectionChange?.(jobId);
          failures = 0;
        } catch (error) {
          if (generation !== this.#generation) return;
          failures += 1;
          this.#options.onConnectionChange?.(jobId, `Reconnecting to media job… ${error instanceof Error ? error.message : String(error)}`);
        }
        await this.#delay(Math.min(10_000, (this.#options.pollIntervalMs ?? 1_000) * 2 ** Math.min(failures, 4)));
      }
    } finally {
      if (this.#watched.get(jobId) === generation) this.#watched.delete(jobId);
    }
  }

  #delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); this.#delays.delete(finish); resolve(); };
      const timer = setTimeout(finish, milliseconds);
      this.#delays.add(finish);
    });
  }

  /** Re-render the card only on meaningful changes: status transitions or ≥1% progress moves. */
  #observe(job: MediaJobSummary): void {
    const status = String(job.status);
    const progress = typeof job.progress === "number" ? job.progress : undefined;
    const previous = this.#state.get(job.id);
    const startupKey = JSON.stringify(job.startupSteps ?? []);
    const changed = !previous || status !== previous.status || startupKey !== previous.startupKey
      || (progress !== undefined && (previous.progress === undefined || Math.abs(progress - previous.progress) >= 0.01));
    const next: { status: string; progress?: number; startupKey: string } = { status, startupKey };
    if (progress !== undefined) next.progress = progress;
    if (changed) this.#state.set(job.id, next);
    if (changed) this.#options.onProgress?.(job);
  }

  #forget(jobId: string): void {
    const index = this.#activeOrder.indexOf(jobId);
    if (index >= 0) this.#activeOrder.splice(index, 1);
    if (this.#state.delete(jobId)) this.#options.onActiveChange?.();
  }
}

/** Pi tool results keep custom metadata in `details`; ignore ordinary tools. */
export function mediaJobIdFromToolResult(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const details = (result as { details?: unknown }).details;
  if (!details || typeof details !== "object") return undefined;
  const mediaJobId = (details as { mediaJobId?: unknown }).mediaJobId;
  return typeof mediaJobId === "string" && mediaJobId ? mediaJobId : undefined;
}
