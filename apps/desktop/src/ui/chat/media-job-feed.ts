import { isTerminalMediaJobStatus, type MediaGenerationReference, type MediaModality, type MediaPromptProposal, type MediaPromptProvenance } from "@fitz/protocol";
import { renderProgressCard, setProgressCardExpanded } from "../primitives/progress-card.js";
import type { ActionFeedback } from "../primitives/action-status.js";
import type { MediaJobSummary } from "./media-job-tracker.js";
import { scrollToLatestIfFollowing } from "./conversation-scroll.js";
import { createMediaCard, createMediaCardSection } from "./media-card.js";
import { mediaCardPresentation, mediaExecutionSettings, mediaPromptChain } from "./media-card-model.js";

type Json = Record<string, any>;


export interface MediaJobFeedOptions {
  messages: HTMLElement;
  finishWork: (completedAt?: string) => void;
  appendAssistant: (text: string, createdAt?: string) => HTMLElement;
  openArtifact: (artifact: Json) => void | Promise<void>;
  downloadArtifact?: (artifact: Json) => Promise<string | undefined>;
  retry: (job: MediaJobSummary) => Promise<MediaJobSummary>;
  editImage: (job: MediaJobSummary, prompt: string, provenance?: MediaPromptProvenance) => Promise<MediaJobSummary>;
  animateImage: (job: MediaJobSummary, prompt: string, provenance?: MediaPromptProvenance) => Promise<MediaJobSummary>;
  watch: (jobId: string) => void;
  showStatus: ActionFeedback;
  errorMessage: (error: unknown) => string;
  requestProposal?: (request: { modality: MediaModality; operation: "edit" | "animate"; prompt: string; refs: MediaGenerationReference[] }, signal?: AbortSignal) => Promise<MediaPromptProposal | undefined>;
}

/** Owns the durable media-job cards that bridge agent work and final answers. */
export class MediaJobFeed {
  readonly #options: MediaJobFeedOptions;
  readonly #rows = new Map<string, HTMLElement>();
  readonly #jobsById = new Map<string, MediaJobSummary>();
  readonly #jobsByArtifactId = new Map<string, MediaJobSummary>();
  readonly #pendingActions = new Set<string>();
  readonly #proposalCleanup = new Map<HTMLElement, () => void>();
  #generation = 0;

  constructor(options: MediaJobFeedOptions) { this.#options = options; }

  reset(): void {
    this.#generation++;
    for (const dispose of this.#proposalCleanup.values()) dispose();
    this.#proposalCleanup.clear();
    this.#pendingActions.clear(); this.#rows.clear(); this.#jobsById.clear(); this.#jobsByArtifactId.clear();
  }

  connectionChanged(jobId: string, message?: string): void {
    const row = this.#rows.get(jobId);
    if (!row) return;
    let notice = row.querySelector<HTMLElement>(".media-job-connection");
    if (!message) { notice?.remove(); return; }
    if (!notice) {
      notice = document.createElement("small");
      notice.className = "media-job-connection";
      notice.setAttribute("role", "status");
      row.querySelector(".progress-card-copy")?.append(notice);
    }
    notice.textContent = message;
  }

  /** Regenerates a durable media result from the message-level regenerate
   * action. Media answers are jobs, not agent runs, so they must use the media
   * retry endpoint instead of the transcript regeneration endpoint. */
  async regenerate(jobId: string): Promise<void> {
    const job = this.#jobsById.get(jobId);
    if (!job) {
      this.#options.showStatus("The original media job is unavailable.", "error");
      return;
    }
    await this.#retry(job);
  }

  render(job: MediaJobSummary, failure?: string, artifact?: Json, placement?: "timeline"): void {
    const previousSteps = this.#jobsById.get(job.id)?.startupSteps;
    if (!job.startupSteps && previousSteps) job = { ...job, startupSteps: previousSteps };
    const { messages } = this.#options;
    if (messages.querySelector(".landing, .new-chat-landing")) messages.replaceChildren();
    const completed = job.status === "completed";
    this.#jobsById.set(job.id, job);
    if (artifact?.id) this.#jobsByArtifactId.set(String(artifact.id), job);
    const presentation = mediaCardPresentation(job, failure, artifact?.name);
    let row = this.#rows.get(job.id);
    const wasTracked = Boolean(row);
    if (!row) {
      row = createMediaCard("media-job-notice");
      row.dataset.mediaJobId = job.id;
      this.#rows.set(job.id, row);
      // Media jobs are durable chat messages, not agent-work details. Keep
      // the creation card visible in the normal conversation while the model
      // and media queue run in the background.
      if (placement === "timeline") messages.append(row);
      else insertMediaCard(messages, row, job.enqueuedAt);
    }
    for (const status of ["queued", "started", "progressing", "completed", "failed", "cancelled", "interrupted"]) row.classList.toggle(status, job.status === status);
    const displayProgress = typeof job.progress === "number" && Number.isFinite(job.progress)
      ? Math.round(Math.min(1, Math.max(0, job.progress)) * 100) : undefined;
    const actions: HTMLElement[] = [];
    if (artifact) {
      actions.push(this.#action("Open", () => this.#options.openArtifact(artifact)));
      if (artifact.id && this.#options.downloadArtifact) actions.push(this.#action("Download", (button) => this.#download(artifact, button), `Download ${job.modality}`));
      if (completed) actions.push(this.#retryAction(job, "Reload"));
    } else if (["failed", "cancelled", "interrupted"].includes(job.status)) actions.push(this.#retryAction(job, "Retry"));
    const terminal = this.#terminal(job.status);
    const generating = displayProgress !== undefined || completed;
    const startupSteps = (job.startupSteps ?? []).map((step) => ({ ...step,
      status: step.status === "running" ? generating ? "completed" as const : terminal ? "failed" as const : step.status : step.status,
    }));
    for (const [panel, dispose] of this.#proposalCleanup) if (row.contains(panel)) { dispose(); this.#proposalCleanup.delete(panel); }
    renderProgressCard(row, {
      title: presentation.title,
      detail: failure ?? (artifact ? presentation.detail : terminal ? presentation.detail
        : displayProgress !== undefined ? `Generating… ${displayProgress}%`
          : startupSteps.findLast((step) => step.status === "running")?.label ?? (job.status === "queued" ? "Waiting for execution" : "Preparing model")),
      status: completed ? "completed" : job.status === "cancelled" ? "cancelled" : terminal ? "failed" : job.status === "queued" ? "queued" : "running",
      fraction: job.progress,
      actions,
      steps: [
        { id: "accepted", label: "Request received", status: "completed" },
        { id: "queue", label: "Waiting for execution", status: job.status === "queued" ? "running" : "completed" },
        ...startupSteps,
        ...(!startupSteps.length ? [{ id: "model", label: "Preparing model", status: generating ? "completed" as const : job.status === "queued" ? "pending" as const : terminal ? "failed" as const : "running" as const }] : []),
        { id: "generation", label: "Generating media", status: completed ? "completed" : terminal ? "failed" : generating ? "running" : "pending" },
        { id: "result", label: "Saving result", status: completed ? "completed" : "pending" },
      ],
      content: this.#specification(job, completed && job.modality === "image" && Boolean(artifact?.id)),
      onExpand: () => this.#revealRow(row!),
    });
    row.querySelector(".progress-card-progress")?.classList.add("media-job-progress");

    if (this.#terminal(job.status) && !row.closest(".media-result-message")) {
      const parent = row.parentElement;
      const content = this.#options.appendAssistant(this.#terminalMessage(job), job.completedAt ?? job.cancelledAt);
      const answer = content.closest<HTMLElement>(".message.assistant");
      if (answer) {
        answer.classList.add("media-result-message");
        answer.dataset.mediaRegenerateJobId = job.id;
        if (job.enqueuedAt) answer.dataset.mediaEnqueuedAt = job.enqueuedAt;
        const actions = answer.querySelector<HTMLElement>(":scope > .message-actions");
        // appendAssistant creates the final response at the bottom. Replace
        // the in-place creation card instead, so completion does not make the
        // result jump to a second location in the conversation.
        answer.remove();
        if (parent?.isConnected && row.parentElement === parent) parent.replaceChild(answer, row);
        answer.insertBefore(row, actions);
      }
    }
    // Only a job that was previously rendered as active may own unfinished
    // work. A terminal job restored from storage must never create/close work.
    if (wasTracked && this.#terminal(job.status)) this.#options.finishWork(job.completedAt ?? job.cancelledAt);
    scrollToLatestIfFollowing(messages);
  }

  #action(label: string, action: (button: HTMLButtonElement) => void | Promise<void>, accessibleLabel = label): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "media-job-open";
    button.textContent = label;
    button.title = accessibleLabel;
    button.setAttribute("aria-label", accessibleLabel);
    button.addEventListener("click", (event) => { event.stopPropagation(); void action(button); });
    return button;
  }

  async #download(artifact: Json, button: HTMLButtonElement): Promise<void> {
    const downloadArtifact = this.#options.downloadArtifact;
    if (!downloadArtifact) return;
    button.disabled = true;
    try {
      const path = await downloadArtifact(artifact);
      if (path) this.#options.showStatus(`Saved ${String(artifact.name ?? "image")}`, "success");
    } catch (error) {
      this.#options.showStatus(this.#options.errorMessage(error), "error");
    } finally {
      button.disabled = false;
    }
  }

  #terminal(status: string): boolean {
    return isTerminalMediaJobStatus(status);
  }

  #terminalMessage(job: MediaJobSummary): string {
    if (job.status === "completed") return job.params?.operation === "edit"
      ? "Here is your edited image!"
      : job.params?.operation === "animate" ? "Here is your animated video!" : `Here is your ${job.modality}!`;
    if (job.status === "cancelled") return `${this.#capitalized(job.modality)} generation was cancelled.`;
    if (job.status === "interrupted") return `${this.#capitalized(job.modality)} generation was interrupted.`;
    return `I couldn't generate your ${job.modality}.`;
  }

  #capitalized(value: string): string { return `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`; }

  #setDetailsOpen(row: HTMLElement, open: boolean, reveal: boolean): void {
    setProgressCardExpanded(row, open, reveal);
  }

  /** After expanding a card, scroll the chat so the card's bottom edge is
   *  visible. Cards near the bottom of the chat open downwards into the fold,
   *  and without this the user must scroll down again to see the details. */
  #revealRow(row: HTMLElement): void {
    const { messages } = this.#options;
    const rowRect = row.getBoundingClientRect();
    const containerRect = messages.getBoundingClientRect();
    const overflow = rowRect.bottom - containerRect.bottom;
    if (overflow <= 0) return; // already fully visible
    messages.scrollTop += overflow;
  }

  #specification(job: MediaJobSummary, imageActions: boolean): HTMLElement {
    const details = document.createElement("div");
    details.className = "media-job-specification";
    const list = document.createElement("dl");
    for (const [key, value] of mediaExecutionSettings(job)) {
      const term = document.createElement("dt");
      term.textContent = key;
      const definition = document.createElement("dd");
      definition.textContent = value;
      list.append(term, definition);
    }
    const settingsSection = createMediaCardSection("media-job-settings", "Settings");
    settingsSection.append(list);
    details.append(settingsSection);
    // The expanded card reads execution facts → next action → provenance.
    if (imageActions) details.append(
      this.#promptActionForm(job, {
        kind: "edit", name: "editPrompt", placeholder: "Describe what should change", ariaLabel: "Edit prompt",
        buttonLabel: "Edit", operation: "edit", submit: (source, prompt, provenance) => provenance ? this.#options.editImage(source, prompt, provenance) : this.#options.editImage(source, prompt),
      }),
      this.#promptActionForm(job, {
        kind: "animate", name: "animationPrompt", placeholder: "Describe movement or camera motion", ariaLabel: "Animation prompt",
        buttonLabel: "Animate", operation: "animate", submit: (source, prompt, provenance) => provenance ? this.#options.animateImage(source, prompt, provenance) : this.#options.animateImage(source, prompt),
      }),
    );
    const chain = document.createElement("ol");
    chain.className = "media-job-prompt-chain";
    for (const item of mediaPromptChain(job, (current) => this.#parentJob(current as MediaJobSummary))) {
      const row = document.createElement("li");
      const stage = document.createElement("span");
      stage.textContent = item.label;
      const prompt = document.createElement("button");
      prompt.type = "button";
      prompt.className = "media-job-prompt-link";
      prompt.textContent = item.prompt;
      prompt.title = `Jump to ${item.label.toLowerCase()} media card`;
      prompt.setAttribute("aria-label", `${item.label}: ${item.prompt}. Jump to media card`);
      prompt.addEventListener("click", (event) => {
        event.stopPropagation();
        this.#jumpToJob(item.jobId);
      });
      row.append(stage, prompt);
      chain.append(row);
    }
    const promptSection = createMediaCardSection("media-job-prompts", "Prompt chain");
    promptSection.append(chain);
    details.append(promptSection);
    return details;
  }

  #parentJob(job: MediaJobSummary): MediaJobSummary | undefined {
    if (typeof job.sourceJobId === "string") return this.#jobsById.get(job.sourceJobId);
    const params = job.params && typeof job.params === "object" ? job.params as Record<string, unknown> : {};
    const refs: unknown[] = Array.isArray(params.refs) ? params.refs : [];
    const source = refs.find((ref: unknown): ref is { artifactId: string } => Boolean(
      ref && typeof ref === "object" && typeof (ref as { artifactId?: unknown }).artifactId === "string",
    ));
    return source ? this.#jobsByArtifactId.get(source.artifactId) : undefined;
  }

  #jumpToJob(jobId: string): void {
    const target = this.#rows.get(jobId);
    if (!target?.isConnected) return;
    this.#setDetailsOpen(target, true, false);
    target.scrollIntoView?.({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    target.classList.remove("jump-target");
    // Restart the transition when the same lineage item is clicked repeatedly.
    void target.offsetWidth;
    target.classList.add("jump-target");
    window.setTimeout(() => target.classList.remove("jump-target"), 1_200);
  }

  #promptActionForm(job: MediaJobSummary, options: {
    kind: "edit" | "animate";
    name: string;
    placeholder: string;
    ariaLabel: string;
    buttonLabel: string;
    operation: "edit" | "animate";
    submit: (job: MediaJobSummary, prompt: string, provenance?: MediaPromptProvenance) => Promise<MediaJobSummary>;
  }): HTMLFormElement {
    const form = createMediaCardSection(`media-job-prompt-action media-job-${options.kind}`, options.buttonLabel, "form") as HTMLFormElement;
    const label = document.createElement("label");
    label.className = "media-job-action-field";
    const controls = document.createElement("span");
    controls.className = "media-job-action-controls";
    const prompt = document.createElement("textarea");
    prompt.rows = 1;
    prompt.name = options.name;
    prompt.required = true;
    prompt.placeholder = options.placeholder;
    prompt.setAttribute("aria-label", options.ariaLabel);
    const resizePrompt = (): void => {
      prompt.style.height = "29px";
      prompt.style.height = `${Math.min(96, Math.max(29, prompt.scrollHeight))}px`;
    };
    prompt.addEventListener("input", resizePrompt);
    const proposalPanel = document.createElement("section");
    proposalPanel.className = "media-job-prompt-proposal media-creation-proposal";
    proposalPanel.hidden = true;
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = `media-job-open media-job-${options.kind}-submit`;
    submit.textContent = options.buttonLabel;
    controls.append(prompt, submit);
    label.append(controls);
    const error = document.createElement("small");
    error.className = "media-job-action-error";
    error.hidden = true;
    form.append(label, proposalPanel, error);
    this.#wirePromptProposal(job, options.operation, prompt, proposalPanel);
    form.addEventListener("click", (event) => event.stopPropagation());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void this.#submitPromptAction(job, prompt, submit, error, options.submit, proposalPanel);
    });
    prompt.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      form.requestSubmit();
    });
    return form;
  }

  async #submitPromptAction(
    job: MediaJobSummary,
    prompt: HTMLTextAreaElement,
    submit: HTMLButtonElement,
    error: HTMLElement,
    action: (job: MediaJobSummary, prompt: string, provenance?: MediaPromptProvenance) => Promise<MediaJobSummary>,
    proposalPanel: HTMLElement,
  ): Promise<void> {
    if (submit.disabled) return;
    const generation = this.#generation;
    const instruction = prompt.value.trim();
    if (!instruction) {
      prompt.setCustomValidity("Enter a prompt");
      prompt.reportValidity();
      return;
    }
    prompt.setCustomValidity("");
    prompt.disabled = true;
    submit.disabled = true;
    this.#proposalCleanup.get(proposalPanel)?.();
    error.hidden = true;
    try {
      const proposalId = proposalPanel.dataset.proposalId;
      const provenance = proposalId ? {
        originalPrompt: proposalPanel.dataset.originalPrompt ?? instruction,
        selectedPrompt: instruction,
        selection: proposalPanel.dataset.selection === "proposal" ? "proposal" : proposalPanel.dataset.selection === "original" ? "original" : "edited-proposal",
        proposalId,
        ...(proposalPanel.dataset.rewriterRouteId ? { rewriterRouteId: proposalPanel.dataset.rewriterRouteId } : {}),
      } satisfies MediaPromptProvenance : undefined;
      const created = await action(job, instruction, provenance);
      if (generation !== this.#generation) return;
      prompt.value = "";
      prompt.style.height = "29px";
      // The source remains available in the prompt lineage, but its editing
      // controls should not stay expanded once a new media job is accepted.
      const source = this.#rows.get(job.id);
      if (source) this.#setDetailsOpen(source, false, false);
      this.render(created);
      this.#options.watch(created.id);
    } catch (caught) {
      if (generation !== this.#generation) return;
      error.textContent = this.#options.errorMessage(caught);
      error.hidden = false;
    } finally {
      prompt.disabled = false;
      submit.disabled = false;
    }
  }

  #wirePromptProposal(job: MediaJobSummary, operation: "edit" | "animate", prompt: HTMLTextAreaElement, panel: HTMLElement): void {
    const requestProposal = this.#options.requestProposal;
    if (!requestProposal) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: AbortController | undefined;
    let sequence = 0;
    this.#proposalCleanup.set(panel, () => {
      sequence++;
      abort?.abort();
      if (timer !== undefined) clearTimeout(timer);
    });
    const sourceRef: MediaGenerationReference = { artifactId: job.artifactId!, modality: "image", role: "source" };
    const schedule = (): void => {
      const value = prompt.value.trim();
      abort?.abort();
      if (timer !== undefined) clearTimeout(timer);
      panel.hidden = true;
      if (panel.dataset.selection !== "proposal" && panel.dataset.selection !== "edited-proposal") {
        delete panel.dataset.proposalId;
        delete panel.dataset.originalPrompt;
        delete panel.dataset.rewriterRouteId;
      }
      const current = ++sequence;
      if (value.length < 2) return;
      panel.hidden = false;
      const status = document.createElement("span");
      status.className = "media-creation-proposal-status";
      status.setAttribute("role", "status");
      const label = document.createElement("span");
      label.textContent = "Preparing a prompt suggestion…";
      const spinner = document.createElement("span");
      spinner.className = "media-creation-proposal-spinner";
      spinner.setAttribute("aria-hidden", "true");
      status.append(label, spinner);
      panel.replaceChildren(status);
      timer = setTimeout(() => {
        if (!panel.isConnected || prompt.disabled) return;
        const controller = new AbortController();
        abort = controller;
        void requestProposal({ modality: operation === "edit" ? "image" : "video", operation, prompt: value, refs: [sourceRef] }, controller.signal).then((proposal) => {
          if (current !== sequence || controller.signal.aborted || !panel.isConnected || prompt.disabled) return;
          if (!proposal) {
            renderProposalUnavailable(panel);
            return;
          }
          panel.dataset.proposalId = proposal.id;
          panel.dataset.originalPrompt = proposal.originalPrompt;
          panel.dataset.rewriterRouteId = proposal.rewriterRouteId;
          panel.dataset.selection = "original";
          panel.replaceChildren();
          panel.append(Object.assign(document.createElement("div"), { className: "media-creation-proposal-heading", textContent: "Prompt suggestion" }), Object.assign(document.createElement("p"), { className: "media-creation-proposal-text", textContent: proposal.proposedPrompt }));
          const actions = document.createElement("div"); actions.className = "media-creation-proposal-actions";
          const use = document.createElement("button"); use.type = "button"; use.textContent = "Use suggestion"; use.className = "media-creation-proposal-use";
          use.addEventListener("click", (event) => { event.stopPropagation(); prompt.value = proposal.proposedPrompt; panel.dataset.selection = "proposal"; panel.hidden = true; });
          const keep = document.createElement("button"); keep.type = "button"; keep.textContent = "Keep original";
          keep.addEventListener("click", (event) => { event.stopPropagation(); panel.hidden = true; });
          actions.append(use, keep); panel.append(actions);
        }).catch(() => { if (current === sequence) renderProposalUnavailable(panel); });
      }, 350);
    };
    prompt.addEventListener("input", () => {
      if (panel.dataset.selection === "proposal" && prompt.value.trim() !== panel.querySelector<HTMLElement>(".media-creation-proposal-text")?.textContent) panel.dataset.selection = "edited-proposal";
      schedule();
    });
  }

  async #retry(job: MediaJobSummary, button?: HTMLButtonElement): Promise<void> {
    if (this.#pendingActions.has(job.id)) return;
    this.#pendingActions.add(job.id);
    const generation = this.#generation;
    if (button) button.disabled = true;
    this.#setRetryBusy(job.id, true);
    try {
      const retried = await this.#options.retry(job);
      if (generation !== this.#generation) return;
      this.render(retried);
      this.#options.watch(retried.id);
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#options.showStatus(this.#options.errorMessage(error), "error");
    } finally {
      if (generation === this.#generation) {
        this.#pendingActions.delete(job.id);
        if (button) button.disabled = false;
        this.#setRetryBusy(job.id, false);
      }
    }
  }

  #retryAction(job: MediaJobSummary, label: "Reload" | "Retry"): HTMLButtonElement {
    const button = this.#action(label, button => this.#retry(job, button), label === "Reload" ? `Regenerate ${job.modality}` : `Retry ${job.modality}`);
    button.dataset.mediaRetry = job.id;
    button.disabled = this.#pendingActions.has(job.id);
    return button;
  }

  #setRetryBusy(jobId: string, busy: boolean): void {
    for (const button of this.#rows.get(jobId)?.querySelectorAll<HTMLButtonElement>("button[data-media-retry]") ?? []) button.disabled = busy;
  }
}

/** Transcript messages are restored before media jobs; place each job back at
 * its submission time instead of collecting every card below the prompts. */
function insertMediaCard(messages: HTMLElement, row: HTMLElement, enqueuedAt?: string): void {
  const timestamp = Date.parse(enqueuedAt ?? "");
  if (!Number.isFinite(timestamp)) { messages.append(row); return; }
  row.dataset.mediaEnqueuedAt = enqueuedAt;
  for (const child of messages.children) {
    if (!(child instanceof HTMLElement)) continue;
    const nextTimestamp = Date.parse(child.dataset.mediaEnqueuedAt
      ?? child.querySelector<HTMLTimeElement>(":scope > .message-actions > time.message-time")?.dateTime
      ?? "");
    if (Number.isFinite(nextTimestamp) && nextTimestamp > timestamp) {
      messages.insertBefore(row, child);
      return;
    }
  }
  messages.append(row);
}

function renderProposalUnavailable(panel: HTMLElement): void {
  panel.hidden = false;
  const status = Object.assign(document.createElement("span"), {
    className: "media-creation-proposal-status",
    textContent: "No prompt suggestion available",
  });
  status.setAttribute("role", "status");
  panel.replaceChildren(status);
}
