import { createCopyButton } from "../primitives/copy-button.js";
import { inferMimeTypeFromFilename } from "@fitz/media";
import type { RequestUsageRecord } from "@fitz/protocol";
import type { PastedAttachment } from "./composer.js";
import type { MessageAttachment } from "./conversation-message-feed.js";
import { attachmentKind, attachmentLimit, formatAttachmentLimit } from "./attachment-policy.js";

export type ActionableMessageRole = "user" | "assistant";

export interface MessageActionsOptions {
  canEdit: () => boolean;
  onEditBlocked: () => void;
  copyText: (text: string) => void | Promise<void>;
  resend: (submission: EditMessageSubmission, article: HTMLElement, originalText: string) => void | Promise<void>;
  regenerate: (article: HTMLElement) => void | Promise<void>;
  onAttachmentError?: (message: string) => void;
}

export interface EditMessageSubmission { text: string; retainedAttachments: MessageAttachment[]; newAttachments: PastedAttachment[] }

/** Owns message metadata, copy actions, and in-bubble user-message editing. */
export class MessageActions {
  readonly #options: MessageActionsOptions;
  readonly #attachmentsByArticle = new WeakMap<HTMLElement, readonly MessageAttachment[]>();
  readonly #textByArticle = new WeakMap<HTMLElement, string>();

  constructor(options: MessageActionsOptions) {
    this.#options = options;
  }

  attach(article: HTMLElement, content: HTMLElement, role: ActionableMessageRole, originalText: string, createdAt?: string, attachments: readonly MessageAttachment[] = []): void {
    const actions = document.createElement("div");
    actions.className = "message-actions";
    const time = document.createElement("time");
    time.className = "message-time";
    time.dateTime = createdAt ?? new Date().toISOString();
    time.textContent = this.#formatTimestamp(createdAt);
    actions.append(time, this.#copyButton(content));
    if (role === "user") {
      this.#attachmentsByArticle.set(article, [...attachments]);
      this.#textByArticle.set(article, originalText);
      actions.append(this.#actionButton("Edit message", this.#editIcon(), () => this.#startEdit(article, content, actions, this.#textByArticle.get(article) ?? "", this.#attachmentsByArticle.get(article) ?? [])));
    }
    else actions.append(this.#actionButton("Regenerate response", this.#regenerateIcon(), () => void this.#options.regenerate(article)));
    article.append(actions);
  }

  setAttachments(article: HTMLElement, attachments: readonly MessageAttachment[]): void {
    this.#attachmentsByArticle.set(article, [...attachments]);
  }

  getAttachments(article: HTMLElement): readonly MessageAttachment[] {
    return this.#attachmentsByArticle.get(article) ?? [];
  }

  setPerformance(content: HTMLElement, usage: RequestUsageRecord): void {
    const time = content.closest("article.message")?.querySelector<HTMLTimeElement>("time.message-time");
    if (!time) return;
    const timestamp = time.dataset.timestampLabel ?? time.textContent ?? "";
    time.dataset.timestampLabel = timestamp;
    const performance = resolveTokenRate(content, usage);
    const effective = performance?.basis === "effective";
    const compact = [timestamp];
    if (effective && performance.durationMs !== undefined) compact.push(`${formatDuration(performance.durationMs)} response`);
    else if (usage.ttftMs !== undefined) compact.push(`${formatDuration(usage.ttftMs)} TTFT`);
    if (performance) compact.push(`${performance.estimated ? "~" : ""}${Math.round(performance.rate)} tok/s`);
    if (usage.promptTokens !== undefined) compact.push(`${formatCompactNumber(usage.promptTokens)} ctx`);
    const model = usage.modelId ?? usage.recipeId;
    if (model) compact.push(model);
    time.textContent = compact.join(" · ");

    const details = [timestamp];
    if (model) details.push(`Model: ${model}`);
    if (effective && performance.durationMs !== undefined) details.push(`Response time after model load: ${formatDuration(performance.durationMs)}`);
    else if (usage.ttftMs !== undefined) details.push(`Time to first token: ${formatDuration(usage.ttftMs)}`);
    if (performance) details.push(performance.estimated
      ? `Estimated ${effective ? "effective " : ""}speed: ~${Math.round(performance.rate)} tok/s`
      : `Generation speed: ${Math.round(performance.rate)} tok/s`);
    if (usage.promptTokens !== undefined) details.push(`Input tokens: ${formatInteger(usage.promptTokens)}`);
    if (usage.completionTokens !== undefined) details.push(`Output tokens: ${formatInteger(usage.completionTokens)}`);
    else if (performance?.tokens !== undefined) details.push(`Estimated output tokens: ~${formatInteger(performance.tokens)}`);
    const modelLoadMs = metadataNumber(usage, "modelLoadMs");
    if (modelLoadMs !== undefined && modelLoadMs >= 1) details.push(`Model load: ${formatDuration(modelLoadMs)}`);
    if (usage.queueWaitMs !== undefined) details.push(`Queue wait: ${formatDuration(usage.queueWaitMs)}`);
    if (usage.durationMs !== undefined) details.push(`Total model time: ${formatDuration(usage.durationMs)}`);
    time.title = details.join("\n");
  }

  #startEdit(article: HTMLElement, content: HTMLElement, actions: HTMLElement, originalText: string, attachments: readonly MessageAttachment[]): void {
    if (!this.#options.canEdit()) { this.#options.onEditBlocked(); return; }
    const originalAttachmentStrip = article.querySelector<HTMLElement>(":scope > .message-attachments");
    if (originalAttachmentStrip) originalAttachmentStrip.hidden = true;
    const bubble = document.createElement("div");
    bubble.className = "message-edit-bubble";
    const attachmentList = document.createElement("div");
    attachmentList.className = "message-edit-attachments";
    const editor = document.createElement("textarea");
    editor.className = "message-inline-editor";
    editor.value = originalText;
    editor.setAttribute("aria-label", "Edit message");
    const controls = document.createElement("div");
    controls.className = "message-edit-controls";
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.multiple = true;
    fileInput.hidden = true;
    const add = this.#textButton("Add files", "message-edit-add");
    const cancel = this.#textButton("Cancel", "message-edit-cancel");
    const send = this.#textButton("Send", "message-edit-send");
    const retainedIds = new Set(attachments.map((attachment) => attachment.id));
    const staged: PastedAttachment[] = [];
    let active = true;
    const cleanup = () => {
      active = false;
      for (const attachment of staged) if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    };
    const restore = () => {
      cleanup();
      bubble.replaceWith(content);
      article.querySelector<HTMLElement>(":scope > .message-attachments")?.removeAttribute("hidden");
      actions.hidden = false;
      article.classList.remove("editing");
    };
    const renderAttachments = () => {
      attachmentList.replaceChildren();
      const existing = attachments.filter((attachment) => retainedIds.has(attachment.id));
      const rows: Array<{ name: string; source: string | undefined; remove: () => void }> = [
        ...existing.map((attachment) => ({
          name: attachment.name,
          source: attachment.dataUrl ?? [...(originalAttachmentStrip?.querySelectorAll<HTMLElement>("[data-attachment-id]") ?? [])]
            .find((element) => element.dataset.attachmentId === attachment.id)?.querySelector<HTMLImageElement>("img")?.src,
          remove: () => { retainedIds.delete(attachment.id); renderAttachments(); },
        })),
        ...staged.map((attachment) => ({
          name: attachment.name,
          source: attachment.dataUrl ?? attachment.previewUrl,
          remove: () => {
            const index = staged.indexOf(attachment);
            if (index >= 0) staged.splice(index, 1);
            if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
            renderAttachments();
          },
        })),
      ];
      for (const row of rows) attachmentList.append(editAttachmentChip(row.name, row.source, row.remove));
      attachmentList.hidden = rows.length === 0;
    };
    const stageFiles = (files: readonly File[]) => {
      for (const file of files) {
        if (retainedIds.size + staged.length >= 16) { this.#options.onAttachmentError?.("A message can contain at most 16 attachments."); break; }
        const kind = attachmentKind(file.type, file.name);
        const limit = attachmentLimit(kind);
        if (file.size > limit) { this.#options.onAttachmentError?.(`${file.name || "Attachment"} is too large (max ${formatAttachmentLimit(limit)}).`); continue; }
        const previewUrl = kind === "image" || kind === "video" ? URL.createObjectURL(file) : undefined;
        staged.push({ file, ...(previewUrl ? { previewUrl } : {}), mimeType: file.type || inferMimeTypeFromFilename(file.name), name: file.name || `file-${Date.now()}`, kind });
      }
      renderAttachments();
    };
    const stageClipboardFile = (file: File) => {
      const kind = attachmentKind(file.type, file.name);
      if (kind !== "image" && kind !== "pdf") return;
      const limit = 5_000_000;
      if (file.size > limit) { this.#options.onAttachmentError?.(`Pasted ${kind} is too large (max 5 MB).`); return; }
      if (retainedIds.size + staged.length >= 16) { this.#options.onAttachmentError?.("A message can contain at most 16 attachments."); return; }
      const reader = new FileReader();
      reader.onload = () => {
        if (!active || typeof reader.result !== "string") return;
        staged.push({ dataUrl: reader.result, mimeType: file.type || (kind === "pdf" ? "application/pdf" : "image/png"), name: file.name || `${kind}-${Date.now()}.${kind === "pdf" ? "pdf" : "png"}`, kind });
        renderAttachments();
      };
      reader.readAsDataURL(file);
    };
    const setBusy = (busy: boolean) => { editor.disabled = busy; add.disabled = busy; cancel.disabled = busy; send.disabled = busy; };
    const submit = async () => {
      const revised = editor.value.trim();
      if (!revised && retainedIds.size + staged.length === 0) { editor.focus(); return; }
      setBusy(true);
      try {
        await this.#options.resend({ text: revised, retainedAttachments: attachments.filter((attachment) => retainedIds.has(attachment.id)), newAttachments: [...staged] }, article, originalText);
        content.textContent = revised;
        content.hidden = !revised;
        this.#textByArticle.set(article, revised);
        restore();
      } catch {
        setBusy(false);
        editor.focus();
      }
    };
    cancel.addEventListener("click", restore);
    add.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => { stageFiles([...(fileInput.files ?? [])]); fileInput.value = ""; });
    send.addEventListener("click", () => void submit());
    editor.addEventListener("paste", (event) => {
      const file = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === "file")?.getAsFile();
      if (file) stageClipboardFile(file);
    });
    editor.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { event.preventDefault(); restore(); }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void submit(); }
    });
    renderAttachments();
    controls.append(fileInput, add, cancel, send);
    bubble.append(attachmentList, editor, controls);
    actions.hidden = true;
    article.classList.add("editing");
    content.replaceWith(bubble);
    editor.focus();
    editor.setSelectionRange(editor.value.length, editor.value.length);
  }

  #actionButton(label: string, icon: SVGElement, action: () => void): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "message-action";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.append(icon);
    button.addEventListener("click", action);
    return button;
  }

  #copyButton(content: HTMLElement): HTMLButtonElement {
    return createCopyButton({
      copyText: this.#options.copyText,
      value: () => content.innerText,
      title: "Copy message",
      className: "message-action",
    });
  }

  #textButton(label: string, className: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    return button;
  }

  #formatTimestamp(value?: string): string {
    const date = value ? new Date(value) : new Date();
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(date);
    const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
    return `${weekday} ${time}`;
  }

  #icon(markup: string): SVGElement {
    const value = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    value.setAttribute("viewBox", "0 0 20 20");
    value.setAttribute("aria-hidden", "true");
    value.innerHTML = markup;
    return value;
  }

  #editIcon(): SVGElement { return this.#icon('<path d="m4.2 14.8.7-3.2 7.8-7.8a1.45 1.45 0 0 1 2.05 2.05L7 13.65z"></path><path d="m11.7 4.8 2.05 2.05"></path>'); }
  #regenerateIcon(): SVGElement { return this.#icon('<path d="M15.5 7.2A6 6 0 1 0 16 11"></path><path d="M15.5 3.8v3.4h-3.4"></path>'); }
}

function editAttachmentChip(name: string, source: string | undefined, onRemove: () => void): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "message-edit-attachment";
  if (source) { const image = document.createElement("img"); image.src = source; image.alt = ""; chip.append(image); }
  const label = document.createElement("span");
  label.textContent = name;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "message-edit-attachment-remove";
  remove.setAttribute("aria-label", `Remove ${name}`);
  remove.textContent = "×";
  remove.addEventListener("click", onRemove);
  chip.append(label, remove);
  return chip;
}


interface TokenRate {
  rate: number;
  tokens: number;
  durationMs: number;
  estimated: boolean;
  basis: "generation" | "effective";
}

function resolveTokenRate(content: HTMLElement, usage: RequestUsageRecord): TokenRate | undefined {
  const estimatedTokens = metadataNumber(usage, "estimatedCompletionTokens") ?? estimateTokens(content.textContent ?? "");
  const tokens = usage.completionTokens ?? estimatedTokens;
  if (tokens === undefined || tokens <= 0) return undefined;

  const responseDurationMs = metadataNumber(usage, "responseDurationMs") ?? usage.durationMs;
  const delivery = metadataString(usage, "outputDelivery");
  const looksAtomic = delivery === "atomic" || (delivery === undefined
    && usage.completionTokens === undefined
    && usage.generationMs !== undefined
    && usage.durationMs !== undefined
    && usage.durationMs >= 250
    && usage.generationMs <= Math.min(100, usage.durationMs * 0.05));
  const basis: TokenRate["basis"] = looksAtomic || usage.generationMs === undefined ? "effective" : "generation";
  const durationMs = basis === "effective" ? responseDurationMs : usage.generationMs;
  if (durationMs === undefined || durationMs <= 0) return undefined;
  return {
    rate: tokens * 1_000 / durationMs,
    tokens,
    durationMs,
    estimated: usage.completionTokens === undefined || basis === "effective",
    basis,
  };
}

function estimateTokens(text: string): number | undefined {
  if (!text) return undefined;
  return Math.max(1, Math.ceil(new TextEncoder().encode(text).byteLength / 4));
}

function metadataNumber(usage: RequestUsageRecord, key: string): number | undefined {
  const value = usage.metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function metadataString(usage: RequestUsageRecord, key: string): string | undefined {
  const value = usage.metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function formatDuration(milliseconds: number): string {
  if (milliseconds < 1_000) return `${Math.round(milliseconds)}ms`;
  const seconds = milliseconds / 1_000;
  return `${seconds < 10 ? Number(seconds.toFixed(1)) : Math.round(seconds)}s`;
}

function formatInteger(value: number): string { return new Intl.NumberFormat().format(value); }

function formatCompactNumber(value: number): string {
  if (value < 1_000) return formatInteger(value);
  if (value < 1_000_000) return `${Number((value / 1_000).toFixed(1))}k`;
  return `${Number((value / 1_000_000).toFixed(1))}m`;
}
