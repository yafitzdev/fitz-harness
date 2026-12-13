import type {
  MediaGenerationOperation,
  MediaGenerationReference,
  MediaModality,
  MediaPromptProposal,
  MediaPromptProvenance,
} from "@fitz/protocol";
import { validateMediaGenerationParams } from "@fitz/media";
import { scrollToLatestIfFollowing } from "./conversation-scroll.js";
import { createMediaCard } from "./media-card.js";

/** Parameters collected from the media creation form, keyed like MediaGenerationParams. */
export interface MediaCreationParams {
  prompt: string;
  promptProvenance?: MediaPromptProvenance;
  /** Zero-based reference chosen as the edit/animation canvas. UI-only; the
   * submitter turns it into the protocol's source role before validation. */
  sourceReferenceIndex?: number;
  size?: string;
  seed?: number;
  negativePrompt?: string;
  lyrics?: string;
  durationSeconds?: number;
  fps?: number;
}

export interface MediaCreationRequest {
  modality: MediaModality;
  operation?: MediaGenerationOperation;
  prompt: string;
  refs: MediaGenerationReference[];
  /** Display names for refs, kept separate from the protocol reference IDs. */
  referenceNames?: readonly string[];
  /** Generates a non-blocking proposal in the host's fast cloud slot. */
  requestProposal?: (request: {
    modality: MediaModality;
    operation?: MediaGenerationOperation;
    prompt: string;
    refs: MediaGenerationReference[];
  }, signal?: AbortSignal) => Promise<MediaPromptProposal | undefined>;
  /** Invoked when the user confirms; the card is dismissed on resolve and stays on reject. */
  onCreate: (params: MediaCreationParams) => Promise<void>;
  /** Invoked when the user explicitly abandons the pending intent. */
  onCancel?: () => void;
}

export interface MediaCreationFormOptions {
  messages: HTMLElement;
}

const MODALITY_LABELS: Record<MediaModality, string> = {
  image: "Image",
  video: "Video",
  audio: "Audio",
};

interface FieldOptions {
  multiline?: boolean;
  required?: boolean;
  type?: string;
  suffix?: string;
  min?: string;
  step?: string;
  placeholder?: string;
}

/**
 * Pre-submission media creation UI embedded in the chat: a card where the user
 * reviews and edits the prompt and the generation parameters before the media
 * job is actually created. Media commands render this card instead of going
 * through the LLM.
 */
export class MediaCreationForm {
  readonly #options: MediaCreationFormOptions;
  #card: HTMLElement | undefined;
  #onCreate: ((params: MediaCreationParams) => Promise<void>) | undefined;
  #onCancel: (() => void) | undefined;
  #request: MediaCreationRequest | undefined;
  #proposalAbort: AbortController | undefined;
  #proposalTimer: ReturnType<typeof setTimeout> | undefined;
  #proposalSequence = 0;
  #proposal: MediaPromptProposal | undefined;
  #provenanceProposal: MediaPromptProposal | undefined;
  #promptControl: HTMLTextAreaElement | undefined;
  #selection: MediaPromptProvenance["selection"] = "original";
  #sourcePrompt = "";
  #suppressProposalInput = false;
  readonly #submitting = new WeakSet<HTMLFormElement>();

  constructor(options: MediaCreationFormOptions) { this.#options = options; }

  show(request: MediaCreationRequest): void {
    this.dismiss();
    this.#request = request;
    this.#onCreate = request.onCreate;
    this.#onCancel = request.onCancel;
    this.#sourcePrompt = request.prompt.trim();
    this.#selection = "original";
    this.#suppressProposalInput = false;
    this.#provenanceProposal = undefined;
    const label = MODALITY_LABELS[request.modality];

    const card = createMediaCard("media-creation-card");
    const title = document.createElement("h2");
    title.textContent = `Create ${label.toLowerCase()}`;

    const form = document.createElement("form");
    form.className = "media-creation-form";
    const promptField = this.#field(request.modality === "audio" ? "Music brief" : "Prompt", "prompt", request.prompt, { multiline: true, required: true });
    const promptControl = promptField.querySelector<HTMLTextAreaElement>("textarea")!;
    this.#promptControl = promptControl;
    form.append(promptField);
    const proposalPanel = document.createElement("section");
    proposalPanel.className = "media-creation-proposal";
    proposalPanel.hidden = true;
    form.append(proposalPanel);

    const parameters = document.createElement("div");
    parameters.className = "media-approval-parameters";
    const sourceAware = (request.operation === "edit" || request.operation === "animate") && request.refs.length > 0;
    const sourceSelector = sourceAware ? this.#sourceSelector(request.refs, request.referenceNames) : undefined;
    const sizePlaceholder = sourceAware ? "Source image (automatic)" : "1000x1000";
    if (request.modality === "image") {
      parameters.append(
        ...(sourceSelector ? [sourceSelector] : []),
        this.#field(sourceAware ? "Size (optional)" : "Size", "size", undefined, { placeholder: sizePlaceholder }),
        this.#field("Seed", "seed", undefined, { type: "number", placeholder: "Random" }),
      );
      form.append(parameters, this.#field("Negative prompt", "negativePrompt", undefined, { multiline: true, placeholder: "Optional" }));
    } else if (request.modality === "video") {
      parameters.append(
        ...(sourceSelector ? [sourceSelector] : []),
        this.#field("Duration", "durationSeconds", undefined, { type: "number", suffix: "seconds", min: "0.1", step: "0.1", placeholder: "Route default" }),
        this.#field("Resolution", "size", undefined, { placeholder: sourceAware ? "Source image (automatic)" : "Route default" }),
        this.#field("Frame rate", "fps", undefined, { type: "number", suffix: "fps", min: "1", step: "1", placeholder: "Route default" }),
      );
      form.append(parameters);
    } else {
      parameters.append(this.#field("Maximum duration", "durationSeconds", undefined, { type: "number", suffix: "seconds", min: "0.1", step: "0.1", placeholder: "Route default" }));
      form.append(
        parameters,
        this.#field("Lyrics", "lyrics", undefined, {
          multiline: true,
          placeholder: "Optional — use [Verse], [Chorus], [Bridge]… Leave blank to auto-write when the brief implies vocals",
        }),
      );
    }

    if (request.refs.length > 0) {
      const references = document.createElement("p");
      references.className = "media-approval-references";
      const counts = referenceCounts(request.refs);
      const detail = (["image", "video", "audio"] as const)
        .flatMap((modality) => counts[modality] ? [`${counts[modality]} ${modality}${counts[modality] === 1 ? "" : "s"}`] : [])
        .join(" · ");
      references.textContent = `${request.refs.length} reference${request.refs.length === 1 ? "" : "s"} attached${detail ? ` · ${detail}` : ""}`;
      form.append(references);
      const usesRef2VA = request.modality === "video"
        && (request.refs.length > 1 || request.refs.some((reference) => reference.modality === "video" || reference.modality === "audio"));
      if (usesRef2VA) {
        const hint = document.createElement("p");
        hint.className = "media-approval-references";
        hint.textContent = "Refer to inputs in the prompt as <Picture 1>, <Video 1>, and <Audio 1>. A video's soundtrack is paired automatically.";
        form.append(hint);
      }
    }

    const actions = document.createElement("footer");
    actions.className = "media-creation-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "media-creation-cancel";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => this.#cancel());
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "media-creation-submit";
    submit.textContent = `Create ${label.toLowerCase()}`;
    actions.append(cancel, submit);
    form.append(actions);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#create(form);
    });
    promptControl.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.#create(form);
      }
    });
    promptControl.addEventListener("input", () => {
      if (this.#suppressProposalInput) { this.#suppressProposalInput = false; return; }
      const value = promptControl.value.trim();
      if (this.#selection === "proposal" && value !== this.#proposal?.proposedPrompt) this.#selection = "edited-proposal";
      else if (this.#selection === "original") {
        if (value !== this.#sourcePrompt) { this.#selection = "custom"; this.#provenanceProposal = undefined; }
        this.#sourcePrompt = value;
      }
      this.#scheduleProposal(value, proposalPanel);
    });

    card.append(title, form);
    this.#options.messages.append(card);
    this.#card = card;
    scrollToLatestIfFollowing(this.#options.messages);
    promptControl.focus();
    this.#scheduleProposal(promptControl.value.trim(), proposalPanel);
  }

  dismiss(cancel = true): void {
    const form = this.#card?.querySelector<HTMLFormElement>("form");
    if (cancel && (!form || !this.#submitting.has(form))) this.#onCancel?.();
    this.#proposalSequence++;
    this.#proposalAbort?.abort();
    this.#proposalAbort = undefined;
    if (this.#proposalTimer !== undefined) clearTimeout(this.#proposalTimer);
    this.#proposalTimer = undefined;
    this.#card?.remove();
    this.#card = undefined;
    this.#onCreate = undefined;
    this.#onCancel = undefined;
    this.#request = undefined;
    this.#promptControl = undefined;
    this.#proposal = undefined;
    this.#provenanceProposal = undefined;
  }

  async #create(form: HTMLFormElement): Promise<void> {
    if (this.#submitting.has(form) || !this.#card?.contains(form)) return;
    const card = this.#card;
    const onCreate = this.#onCreate;
    if (!onCreate) return;
    const params = this.#readParams(form);
    if (!params.prompt) return;
    if (this.#request?.requestProposal) {
      const provenanceProposal = this.#provenanceProposal ?? this.#proposal;
      if (provenanceProposal) {
        params.promptProvenance = {
          originalPrompt: provenanceProposal.originalPrompt,
          selectedPrompt: params.prompt,
          selection: this.#selection,
          proposalId: provenanceProposal.id,
          rewriterRouteId: provenanceProposal.rewriterRouteId,
        };
      } else {
        params.promptProvenance = { originalPrompt: this.#sourcePrompt || params.prompt, selectedPrompt: params.prompt, selection: this.#selection };
      }
    }
    for (const control of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")) control.setCustomValidity("");
    const generationParams = { ...params };
    delete generationParams.sourceReferenceIndex;
    try { validateMediaGenerationParams(generationParams); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const fieldName = message.split(" ", 1)[0];
      const control = fieldName ? form.querySelector<HTMLInputElement>(`[data-creation-field='${fieldName}']`) : undefined;
      control?.setCustomValidity(message);
      control?.reportValidity();
      return;
    }
    this.#submitting.add(form);
    this.#proposalSequence++;
    this.#proposalAbort?.abort();
    if (this.#proposalTimer !== undefined) clearTimeout(this.#proposalTimer);
    const controls = [...form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>("input, textarea, select, button")];
    for (const control of controls) control.disabled = true;
    try {
      await onCreate(params);
      if (this.#card === card) this.dismiss(false);
    } catch {
      for (const control of controls) control.disabled = false;
    } finally {
      this.#submitting.delete(form);
    }
  }

  #cancel(): void {
    this.dismiss();
  }

  #readParams(form: HTMLFormElement): MediaCreationParams {
    const params: MediaCreationParams = { prompt: "" };
    for (const control of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("[data-creation-field]")) {
      const name = control.dataset.creationField!;
      const value = control.value.trim();
      if (!value) continue;
      if (name === "prompt") { params.prompt = value; continue; }
      if (control instanceof HTMLInputElement && control.type === "number") {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) (params as unknown as Record<string, unknown>)[name] = numeric;
      } else if (name === "sourceReferenceIndex") {
        const numeric = Number(value);
        if (Number.isSafeInteger(numeric) && numeric >= 0) params.sourceReferenceIndex = numeric;
      } else {
        (params as unknown as Record<string, unknown>)[name] = value;
      }
    }
    return params;
  }

  #scheduleProposal(prompt: string, panel: HTMLElement): void {
    const request = this.#request;
    if (!request?.requestProposal || prompt.length < 2) {
      this.#proposalAbort?.abort();
      panel.hidden = true;
      this.#proposal = undefined;
      return;
    }
    this.#proposalAbort?.abort();
    if (this.#proposalTimer !== undefined) clearTimeout(this.#proposalTimer);
    const sequence = ++this.#proposalSequence;
    this.#proposal = undefined;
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
    this.#proposalTimer = setTimeout(() => {
      this.#proposalTimer = undefined;
      const abort = new AbortController();
      this.#proposalAbort = abort;
      void request.requestProposal!({ modality: request.modality, ...(request.operation ? { operation: request.operation } : {}), prompt, refs: request.refs }, abort.signal)
        .then((proposal) => {
          if (sequence !== this.#proposalSequence || this.#request !== request || abort.signal.aborted) return;
          this.#proposalAbort = undefined;
          if (proposal && proposal.originalPrompt !== prompt) {
            this.#renderProposalUnavailable(panel);
            return;
          }
          if (!proposal) {
            this.#renderProposalUnavailable(panel);
            return;
          }
          this.#proposal = proposal;
          this.#renderProposal(panel, proposal);
        })
        .catch(() => { if (sequence === this.#proposalSequence) this.#renderProposalUnavailable(panel); })
        .finally(() => { if (this.#proposalAbort === abort) this.#proposalAbort = undefined; });
    }, 350);
  }

  #renderProposal(panel: HTMLElement, proposal: MediaPromptProposal): void {
    panel.hidden = false;
    panel.replaceChildren();
    const heading = document.createElement("div");
    heading.className = "media-creation-proposal-heading";
    heading.textContent = "Prompt suggestion";
    const text = document.createElement("p");
    text.className = "media-creation-proposal-text";
    text.textContent = proposal.proposedPrompt;
    const actions = document.createElement("div");
    actions.className = "media-creation-proposal-actions";
    const use = document.createElement("button");
    use.type = "button";
    use.className = "media-creation-proposal-use";
    use.textContent = "Use suggestion";
    use.addEventListener("click", () => {
      if (!this.#promptControl) return;
      this.#suppressProposalInput = true;
      this.#promptControl.value = proposal.proposedPrompt;
      this.#provenanceProposal = proposal;
      this.#selection = "proposal";
      this.#promptControl.dispatchEvent(new Event("input", { bubbles: true }));
      this.#selection = "proposal";
      panel.hidden = true;
    });
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "media-creation-proposal-dismiss";
    dismiss.textContent = "Keep original";
    dismiss.addEventListener("click", () => { panel.hidden = true; });
    actions.append(use, dismiss);
    panel.append(heading, text, actions);
  }

  #renderProposalUnavailable(panel: HTMLElement): void {
    panel.hidden = false;
    const status = Object.assign(document.createElement("span"), {
      className: "media-creation-proposal-status",
      textContent: "No prompt suggestion available",
    });
    status.setAttribute("role", "status");
    panel.replaceChildren(status);
  }

  #field(labelText: string, name: string, value: string | undefined, options: FieldOptions = {}): HTMLLabelElement {
    const label = document.createElement("label");
    label.className = `media-approval-field${options.multiline ? " media-prompt-field" : ""}`;
    const title = document.createElement("span");
    title.textContent = labelText;
    const control = options.multiline ? document.createElement("textarea") : document.createElement("input");
    control.dataset.creationField = name;
    if (control instanceof HTMLInputElement) control.type = options.type ?? "text";
    control.value = value ?? "";
    control.required = Boolean(options.required);
    if (options.placeholder) control.placeholder = options.placeholder;
    if (control instanceof HTMLInputElement) {
      if (options.min) control.min = options.min;
      if (options.step) control.step = options.step;
    }
    const shell = document.createElement("span");
    shell.className = "media-approval-control";
    shell.append(control);
    if (options.suffix) shell.append(Object.assign(document.createElement("span"), { className: "media-approval-suffix", textContent: options.suffix }));
    label.append(title, shell);
    return label;
  }

  #sourceSelector(refs: readonly MediaGenerationReference[], referenceNames?: readonly string[]): HTMLLabelElement {
    const label = document.createElement("label");
    label.className = "media-approval-field";
    const title = document.createElement("span");
    title.textContent = "Canvas reference";
    const select = document.createElement("select");
    select.dataset.creationField = "sourceReferenceIndex";
    for (const [index, reference] of refs.entries()) {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = referenceLabel(reference, index, referenceNames?.[index]);
      select.append(option);
    }
    const shell = document.createElement("span");
    shell.className = "media-approval-control";
    shell.append(select);
    label.append(title, shell);
    return label;
  }
}

function referenceCounts(refs: readonly MediaGenerationReference[]): Record<MediaModality, number> {
  const counts: Record<MediaModality, number> = { image: 0, video: 0, audio: 0 };
  for (const reference of refs) counts[reference.modality ?? "image"]++;
  return counts;
}

function referenceLabel(reference: MediaGenerationReference, index: number, displayName?: string): string {
  const name = displayName?.trim();
  if (name) return `Reference ${index + 1} · ${name}`;
  const label = "artifactId" in reference ? reference.artifactId : reference.url;
  const tail = label.length > 18 ? `…${label.slice(-14)}` : label;
  return `Reference ${index + 1}${tail ? ` · ${tail}` : ""}`;
}
