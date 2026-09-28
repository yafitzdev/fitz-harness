import type { EngineStartupProgress, EngineStartupStep } from "@fitz/protocol";
import { renderProgressCard, type ProgressStep } from "../primitives/progress-card.js";

export interface StartupUpdate {
  loadId?: string;
  phase: "engine" | "prompt" | "first-token";
  steps: EngineStartupStep[];
  progress?: EngineStartupProgress | undefined;
  admitted?: boolean;
}

// Shares of one complete load, NOT phase-local percentages or an elapsed-time
// estimate. Uninstrumented phases hold their position until completion evidence.
const phases = [
  { id: "opening_artifact", label: "Opening model artifact", start: 5, end: 50 },
  { id: "loading_weights", label: "Loading weights", start: 50, end: 75 },
  { id: "pinning_host_state", label: "Preparing host state cache", start: 75, end: 82 },
  { id: "pinning_host_kv", label: "Preparing host KV cache", start: 82, end: 89 },
  { id: "preparing_cuda_graphs", label: "Initializing CUDA graphs", start: 89, end: 97 },
  { id: "ready", label: "Checking engine readiness", start: 97, end: 99 },
] as const;

/** A model-load card only. Submission, queueing and prefill use the work label. */
export class StartupTimeline {
  #steps: EngineStartupStep[] = [];
  #progress: EngineStartupProgress | undefined;
  #percent = 0;
  #loading = false;
  #observedLoad = false;
  #status: "running" | "completed" | "failed" | "cancelled" = "running";
  #workLabel = "Preparing response";
  #detail = "Preparing model";
  #loadId: string | undefined;
  #pastPrompt = false;
  readonly #retiredLoads = new Set<string>();
  constructor(readonly element: HTMLElement) { element.hidden = true; }
  get complete(): boolean { return this.#status !== "running"; }
  get loading(): boolean { return this.#loading; }
  get workLabel(): string { return this.#loading ? "Loading model" : this.#workLabel; }

  label(label: string): void {
    if (this.#loading || this.complete || this.#pastPrompt) return;
    this.#workLabel = label === "Thinking" ? "Waiting for first token" : label;
    // Labels alone are not evidence of a load. Never create a card from them.
  }

  update(update: StartupUpdate): void {
    if (update.loadId && this.#retiredLoads.has(update.loadId)) return;
    const newLoad = update.loadId !== undefined && update.loadId !== this.#loadId;
    const activeStep = update.steps.some((step) => step.status === "running");
    const ready = update.steps.some((step) => step.id === "ready" && step.status === "completed");
    // A durable snapshot may already be past loading when the chat is reopened.
    // Only a correlated load creates history; warm requests have no load ID.
    if (!this.#observedLoad && update.loadId && ready) {
      this.#loadId = update.loadId;
      this.#observedLoad = true;
      this.#loading = true;
    }
    if (this.#observedLoad && (!update.loadId || update.loadId === this.#loadId)) this.#mergeSteps(update.steps);
    if (update.phase !== "engine") {
      this.#pastPrompt = true;
      this.#workLabel = update.phase === "first-token" ? "Working" : "Waiting for first token";
      // Dispatch/first output proves readiness even if a short load completed
      // between health polls. Warm requests never create a card.
      if (this.#loading) this.finish("completed");
      return;
    }
    if (ready) {
      if (!update.loadId || !this.#loadId || update.loadId === this.#loadId) this.finish("completed");
      return;
    }
    if ((this.complete || this.#pastPrompt) && !newLoad) return;
    if (!activeStep && !update.progress && !update.loadId) return;
    if (newLoad) {
      if (this.#loadId) this.#retiredLoads.add(this.#loadId);
      this.#loadId = update.loadId;
      // Acquiring the first identity during preparation is not a second load.
      if (this.complete || this.#pastPrompt || this.#retiredLoads.size > 0) {
        this.#steps = []; this.#progress = undefined; this.#percent = 0;
      }
      this.#status = "running"; this.#pastPrompt = false;
    }
    this.#loading = true;
    this.#observedLoad = true;
    this.#mergeSteps(update.steps);
    const progress = update.progress;
    const phase = phases.find((item) => item.id === progress?.phase);
    const measured = progress && progress.total > 0 ? Math.min(1, Math.max(0, progress.completed / progress.total)) : 0;
    const step = this.#steps.findLast((item) => item.status === "running");
    let percent = this.#percent;
    if (step?.id === "capacity") percent = 99;
    else if (phase) percent = phase.start + measured * (phase.end - phase.start);
    else if (progress) percent = 5 + measured * 90;
    else if (step?.id.startsWith("weights-")) percent = 5;
    else {
      const preparation = ["runtime", "release", "validation", "resources", "launch-0", "process-0"];
      percent = preparation.filter((id) => this.#steps.some((item) => item.id === id && ["completed", "skipped"].includes(item.status))).length / preparation.length * 5;
    }
    // Phase transitions and engine-internal retries never rewind the same load.
    if (percent >= this.#percent) {
      if (progress) this.#progress = progress;
      this.#detail = step?.id === "capacity" ? "Checking model context capacity" : phase?.label ?? step?.label ?? "Initializing model";
    }
    this.#percent = Math.min(99, Math.max(this.#percent, percent));
    this.render();
  }

  finish(status: "completed" | "failed" | "cancelled", detail?: string): void {
    if (this.complete) return;
    this.#status = status;
    this.#detail = status === "completed" ? "Model ready" : detail ?? "Model loading stopped";
    if (status === "completed") this.#percent = 100;
    this.#loading = false;
    if (status === "completed") {
      this.#steps = this.#steps.map((step) => step.status === "running" || step.status === "pending" ? { ...step, status: "completed" } : step);
    }
    // Actual loads remain inspectable after completion. Warm requests never
    // rendered a card and must not acquire one at the first-token boundary.
    if (this.#observedLoad) this.render();
  }

  #mergeSteps(steps: EngineStartupStep[]): void {
    for (const step of steps) {
      const index = this.#steps.findIndex((item) => item.id === step.id);
      if (index < 0) this.#steps.push({ ...step });
      else if (!(this.#steps[index]?.status === "completed" && ["running", "pending"].includes(step.status))) this.#steps[index] = { ...step };
    }
  }

  render(): void {
    this.element.hidden = !this.#observedLoad;
    const steps: ProgressStep[] = this.#steps.map((step) => ({ ...step }));
    if (phases.some((phase) => phase.id === this.#progress?.phase)) {
      const phaseIndex = phases.findIndex((phase) => phase.id === this.#progress?.phase);
      const at = steps.findIndex((step) => step.id.startsWith("weights-"));
      steps.splice(at < 0 ? steps.length : at + 1, 0, ...phases.map((phase, index): ProgressStep => ({
        id: `engine-phase:${phase.id}`, label: `${phase.label} (${phase.end - phase.start}%)`, depth: 1,
        status: this.#percent === 100 || index < phaseIndex ? "completed" : index === phaseIndex ? "running" : "pending",
      })));
    }
    renderProgressCard(this.element, { title: this.#status === "completed" ? "Model ready" : "Loading model",
      detail: `${Math.floor(this.#percent)}% · ${this.#detail}`, status: this.#status,
      fraction: this.#percent / 100, steps });
  }
}
