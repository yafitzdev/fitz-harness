import type { EngineStartupProgress, EngineStartupStep } from "@fitz/protocol";
import { renderProgressCard, setProgressCardExpanded, type ProgressStep } from "../primitives/progress-card.js";

export interface StartupUpdate {
  phase: "engine" | "prompt" | "first-token";
  steps: EngineStartupStep[];
  progress?: EngineStartupProgress | undefined;
  admitted?: boolean;
}

/** One response's preparation, from the visible user message to first output. */
export class StartupTimeline {
  readonly #preparation = new Map<string, ProgressStep>();
  #engine: ProgressStep[] = [];
  readonly #phases = new Map<string, ProgressStep>();
  #phase: "submission" | "queue" | "engine" | "prompt" | "first-token" = "submission";
  #detail = "Preparing conversation";
  #status: "running" | "completed" | "failed" | "cancelled" = "running";
  #fraction: number | undefined;
  #admitted = false;
  constructor(readonly element: HTMLElement) {}
  get complete(): boolean { return this.#status !== "running"; }

  label(label: string): void {
    if (this.complete) return;
    if (label.startsWith("Queued")) {
      this.#admitted = true;
      this.#finishPreparation(); this.#phase = "queue";
    } else if (label === "Thinking") {
      this.#finishPreparation(); this.#phase = "prompt";
    } else if (label === "Loading model" || label === "Preparing model") {
      this.#finishPreparation(); this.#phase = "engine";
    } else if (label === "Working") {
      this.#admitted = true;
      this.#finishPreparation();
      // Run admission is not engine readiness. Keep showing startup.
      if (this.#phase === "submission") { this.#finishPreparation(); this.#phase = "queue"; }
      label = "Waiting for model execution";
    } else {
      this.#finishPreparation();
      this.#preparation.set(label, { id: `submission:${label}`, label, status: "running" });
    }
    this.#detail = label;
    this.render();
  }

  update(update: StartupUpdate): void {
    if (this.complete) return;
    if (update.admitted !== false) { this.#admitted = true; this.#finishPreparation(); }
    this.#phase = update.phase;
    for (const step of update.steps) {
      const index = this.#engine.findIndex((existing) => existing.id === step.id);
      if (index < 0) this.#engine.push({ ...step });
      else this.#engine[index] = { ...step };
    }
    const progress = update.progress;
    this.#fraction = progress && progress.total > 0 ? progress.completed / progress.total : undefined;
    if (progress?.phase) {
      for (const phase of this.#phases.values()) phase.status = "completed";
      const label = progress.phase.replaceAll("_", " ");
      this.#phases.set(progress.phase, { id: `engine-phase:${progress.phase}`, depth: 1, label: label.charAt(0).toUpperCase() + label.slice(1), status: "running",
        ...(this.#fraction !== undefined ? { detail: `${Math.round(Math.min(1, Math.max(0, this.#fraction)) * 100)}%` } : {}) });
    }
    if (update.phase !== "engine") {
      for (const phase of this.#phases.values()) phase.status = "completed";
      for (const step of this.#engine) if (step.status === "running") step.status = "completed";
    }
    const loading = this.#engine.findLast((step) => step.id.startsWith("weights-"));
    if (loading?.status === "completed" || loading?.status === "failed") for (const phase of this.#phases.values()) phase.status = loading.status;
    this.#detail = update.phase === "prompt" ? "Processing prompt · waiting for first token"
      : [...this.#phases.values()].findLast((step) => step.status === "running")?.label
        ?? this.#engine.findLast((step) => step.status === "running")?.label
        ?? (this.#engine.at(-1)?.id === "ready" ? "Model ready · preparing conversation" : "Waiting for model availability");
    if (update.phase === "first-token") this.finish("completed");
    else this.render();
  }

  finish(status: "completed" | "failed" | "cancelled", detail?: string): void {
    if (this.complete) return;
    this.#status = status;
    if (status === "completed") { this.#phase = "first-token"; this.#finishPreparation(); }
    this.#detail = detail ?? (status === "completed" ? "First token received" : status === "cancelled" ? "Stopped before first token" : "Response preparation failed");
    this.render();
    if (status === "completed") setProgressCardExpanded(this.element, false, false);
  }

  #finishPreparation(): void { for (const step of this.#preparation.values()) if (step.status === "running") step.status = "completed"; }

  render(): void {
    const ready = this.#phase === "prompt" || this.#phase === "first-token";
    const started = this.#phase === "engine" || ready;
    const steps: ProgressStep[] = [
      { id: "message", label: "Message received", status: "completed" },
      ...this.#preparation.values(),
      { id: "queue", label: "Waiting for execution", status: !this.#admitted ? "pending" : started ? "completed" : "running" },
    ];
    if (this.#engine.length) {
      for (const step of this.#engine) {
        steps.push({ ...step });
        if (step.id.startsWith("weights-")) steps.push(...[...this.#phases.values()].map((phase) => ({ ...phase })));
      }
    } else {
      steps.push({ id: "model", label: "Preparing model", status: ready ? "completed" : this.#phase === "engine" ? "running" : "pending", ...(ready ? { detail: "Model available" } : {}) });
      steps.push(...[...this.#phases.values()].map((phase) => ({ ...phase })));
    }
    steps.push(
      { id: "prompt", label: "Processing prompt", status: this.#phase === "first-token" ? "completed" : ready ? "running" : "pending" },
      { id: "first-token", label: "Generating first token", status: this.#phase === "first-token" ? "completed" : "pending" },
    );
    if (this.#status === "failed" || this.#status === "cancelled") {
      for (const step of steps) if (step.status === "running") { step.status = this.#status === "failed" ? "failed" : "skipped"; step.detail = this.#detail; }
    }
    renderProgressCard(this.element, { title: this.#status === "completed" ? "Response started" : "Preparing response", detail: this.#detail, status: this.#status, fraction: this.#phase === "engine" ? this.#fraction : undefined, steps });
  }
}
