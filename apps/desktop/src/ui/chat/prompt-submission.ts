import { isActiveRunConflict } from "./run-submission-error.js";
import type { AgentEffort, BrowserAgentContext, MediaGenerationOperation, MediaGenerationReference, MediaModality, MediaPromptProposal, MediaPromptProvenance } from "@fitz/protocol";
import type { ComposerSubmission, PastedAttachment } from "./composer.js";
import type { MediaCreationParams } from "./media-creation-form.js";
import type { MessageAttachment } from "./conversation-message-feed.js";
import { serializeComposerReferences } from "./composer-references.js";
import { normalizeMediaSubmission } from "./media-command.js";

export type PromptMessageContent = string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;

export interface PromptRunSettings {
  routeId: string;
  effort: AgentEffort;
  maxTokens: number;
  temperature: number;
  accessMode: string;
}

export interface PromptSubmissionOptions {
  draft: () => ComposerSubmission;
  peekAttachments: () => PastedAttachment[];
  /** Returns an ephemeral capability for the currently visible browser. The
   * agent decides whether to inspect it; no page data is attached on send. */
  browserContext?: () => Promise<BrowserAgentContext | undefined>;
  consumeAttachments: (attachments: readonly PastedAttachment[]) => void;
  sessionId: () => string | undefined;
  isSessionCurrent?: (sessionId: string) => boolean;
  /** Return unsent text to the draft of the chat it was typed in. */
  recoverDraft?: (sessionId: string, content: string) => void;
  /** The chat already has a reply running; follow it again. */
  onActiveRunConflict?: (sessionId: string) => void;
  settings: () => PromptRunSettings;
  ensureSession: (title: string, routeId?: string) => Promise<string | undefined>;
  openNewChat: () => void;
  clearDraft: (options?: { preserveIntent?: boolean }) => void;
  setDraft: (value: string) => void;
  resetWarmup: () => void;
  activeIntentId?: () => string | undefined;
  detachIntent?: (intentId: string | undefined) => void;
  waitForIntent?: (intentId: string | undefined) => Promise<void>;
  retireIntent?: (intentId: string | undefined) => void;
  releaseIntent?: (intentId: string | undefined) => void | Promise<void>;
  uploadAttachment: (sessionId: string, attachment: PastedAttachment) => Promise<{ id: string; name?: string; mimeType?: string; kind?: string; byteSize?: number }>;
  discardUploadedAttachment: (sessionId: string, artifactId: string) => Promise<void>;
  clearLanding: () => void;
  appendUser: (content: string, attachments?: readonly MessageAttachment[]) => HTMLElement | void;
  replaceUserAttachments?: (message: HTMLElement, attachments: readonly MessageAttachment[]) => void;
  messageAttachments: (message: HTMLElement) => readonly MessageAttachment[];
  persistUserMessage: (sessionId: string, content: string, clientMessageId: string, attachmentIds?: string[], includeRecentImageResult?: boolean, runRequest?: Record<string, unknown>) => Promise<string>;
  appendSteer: (content: string) => HTMLElement;
  pushHistory: (content: string) => void;
  addTokenEstimate: (content: string) => void;
  refreshContext: () => void;
  refreshControls: () => void;
  runId: () => string | undefined;
  beginStartup?: (sessionId: string, intentId?: string) => { stage: (label: string) => void; fail: (message: string) => void } | undefined;
  startRun: (request: {
    model: string;
    effort: AgentEffort;
    max_tokens: number;
    temperature: number;
    sessionId: string;
    accessMode: string;
    clientRequestId?: string;
    executionIntentId?: string;
    persistedMessageId?: string;
    attachments?: Array<{ artifactId: string }>;
    browserContext?: BrowserAgentContext;
    messages: Array<{ role: "user"; content: PromptMessageContent }>;
  }, onAccepted: () => void) => Promise<void>;
  /** Submits a media job straight to the media-job pipeline, bypassing the LLM entirely. */
  submitMedia: (request: {
    routeId: string;
    clientRequestId: string;
    modality: MediaModality;
    operation?: "generate" | "edit" | "animate" | "reference";
    prompt: string;
    sessionId: string;
    size?: string;
    seed?: number;
    negativePrompt?: string;
    lyrics?: string;
    durationSeconds?: number;
    fps?: number;
    refs?: MediaGenerationReference[];
    executionIntentId?: string;
    promptProvenance?: MediaPromptProvenance;
  }) => Promise<{ id: string }>;
  /** Optional fail-soft host service for prompt proposals in the fast slot. */
  requestMediaPromptProposal?: (request: {
    modality: MediaModality;
    operation?: MediaGenerationOperation;
    prompt: string;
    refs: MediaGenerationReference[];
  }, signal?: AbortSignal) => Promise<MediaPromptProposal | undefined>;
  /** Shows the inline media creation card (prompt + parameters) in the chat for a media command. */
  showMediaCreation: (request: {
    modality: MediaModality;
    operation?: MediaGenerationOperation;
    prompt: string;
    refs: MediaGenerationReference[];
    referenceNames?: readonly string[];
    requestProposal?: (request: { modality: MediaModality; operation?: MediaGenerationOperation; prompt: string; refs: MediaGenerationReference[] }, signal?: AbortSignal) => Promise<MediaPromptProposal | undefined>;
    onCancel?: () => void;
    submit: (params: MediaCreationParams) => Promise<void>;
  }) => void;
  /** Renders the queued media card and starts following the job (separate from agent runs). */
  onMediaJobSubmitted: (jobId: string, modality: MediaModality) => void;
  steerRun: (content: string) => Promise<void>;
  showError: (message: string) => void;
  errorMessage: (error: unknown) => string;
}

type UploadedAttachment = {
  artifact: Awaited<ReturnType<PromptSubmissionOptions["uploadAttachment"]>>;
  attachment: PastedAttachment;
};

interface RetryableRunSubmission {
  sessionId: string;
  content: string;
  settings: PromptRunSettings;
  attachments: readonly PastedAttachment[];
  uploaded: readonly UploadedAttachment[];
  clientRequestId: string;
  browserContext?: BrowserAgentContext;
}

interface RetryableMediaMessage {
  sessionId: string;
  displayContent: string;
  clientMessageId: string;
}

/** Prompt used when a media command is submitted with no trailing prompt text. */
const DEFAULT_MEDIA_PROMPTS: Record<MediaModality, string> = {
  image: "a vivid, detailed image",
  video: "a short video clip",
  audio: "a short audio clip",
};

/** Owns first-message session creation, attachment upload, run submission, and steering. */
export class PromptSubmissionController {
  readonly #options: PromptSubmissionOptions;
  #pendingSubmission: Promise<void> | undefined;
  #pendingSubmissionKey: string | undefined;
  #retryableRun: RetryableRunSubmission | undefined;
  #retryableMediaMessage: RetryableMediaMessage | undefined;

  constructor(options: PromptSubmissionOptions) { this.#options = options; }

  get admitting(): boolean { return this.#pendingSubmission !== undefined; }

  async submit(submitted?: string | ComposerSubmission, existingUserMessage?: HTMLElement, persistedMessageId?: string): Promise<void> {
    const captured = normalizeMediaSubmission(submitted ?? this.#options.draft());
    const submissionKey = pendingSubmissionKey(captured, existingUserMessage, persistedMessageId);
    if (this.#pendingSubmission) {
      const duplicate = submissionKey === this.#pendingSubmissionKey;
      await this.#pendingSubmission;
      if (duplicate) return;
      // A distinct Enter press during slow first-chat creation must not vanish.
      // Restore it as an editable draft once the earlier admission resolves;
      // the user can then send it as steering or as the next regular turn.
      const currentDraft = submissionText(this.#options.draft());
      const queuedDraft = submissionText(captured);
      const recovered = mergeDraftText(currentDraft, queuedDraft);
      if (recovered) this.#options.setDraft(recovered);
      this.#options.refreshContext();
      this.#options.refreshControls();
      return;
    }
    let resolveAdmission!: () => void;
    const admission = new Promise<void>((resolve) => { resolveAdmission = resolve; });
    this.#pendingSubmission = admission;
    this.#pendingSubmissionKey = submissionKey;
    const releaseAdmission = () => {
      if (this.#pendingSubmission !== admission) return;
      this.#pendingSubmission = undefined;
      this.#pendingSubmissionKey = undefined;
      resolveAdmission();
    };
    try { await this.#submitOnce(captured, existingUserMessage, persistedMessageId, releaseAdmission); }
    finally { releaseAdmission(); }
  }

  async submitQueued(content: string, settings: PromptRunSettings, clientRequestId: string, onAccepted: () => void, onRejected: () => void): Promise<void> {
    if (this.#pendingSubmission) { onRejected(); return; }
    let release!: () => void;
    const admission = new Promise<void>((resolve) => { release = resolve; });
    this.#pendingSubmission = admission;
    this.#pendingSubmissionKey = `queued:${content}`;
    const releaseAdmission = () => { if (this.#pendingSubmission === admission) { this.#pendingSubmission = undefined; this.#pendingSubmissionKey = undefined; release(); } };
    try { await this.#submitOnce({ content }, undefined, undefined, releaseAdmission, { settings, detached: true, clientRequestId, onAccepted, onRejected }); }
    finally { releaseAdmission(); }
  }

  async #submitOnce(
    submitted: string | ComposerSubmission | undefined,
    existingUserMessage: HTMLElement | undefined,
    persistedMessageId: string | undefined,
    releaseAdmission: () => void,
    queued?: { settings: PromptRunSettings; detached: true; clientRequestId: string; onAccepted: () => void; onRejected: () => void },
  ): Promise<void> {
    const draft = normalizeMediaSubmission(submitted ?? this.#options.draft());
    const content = contentWithReferences(draft).trim();
    const mediaCommand = draft.mediaCommand;
    const executionIntentId = existingUserMessage || queued?.detached ? undefined : this.#options.activeIntentId?.();
    if (!mediaCommand) this.#retryableMediaMessage = undefined;
    // Inline edit/regenerate reuses the durable user turn and must not consume
    // unrelated attachments that are still sitting in the composer.
    const attachments = existingUserMessage || queued?.detached ? [] : this.#options.peekAttachments();
    // A media command with no prompt text is still a valid submission: media
    // commands generate with a default prompt instead of being silently dropped.
    if (!content && attachments.length === 0 && !mediaCommand && !persistedMessageId) return;
    const settings = queued?.settings ?? this.#options.settings();
    if (!settings.routeId && !mediaCommand) { this.#options.showError("No model route is available"); return; }
    let sessionId = this.#options.sessionId();
    if (!sessionId) {
      try { sessionId = await this.#options.ensureSession(titleFrom(content), settings.routeId || undefined); }
      catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        if (!existingUserMessage) this.#restoreSubmissionDraft(draft);
        this.#options.showError(this.#options.errorMessage(error)); return;
      }
    }
    if (!sessionId) { this.#options.openNewChat(); return; }
    if (this.#options.isSessionCurrent?.(sessionId) === false) return;

    this.#options.resetWarmup();
    let submittedUserMessage: HTMLElement | undefined;
    if (!mediaCommand && !queued?.detached && !existingUserMessage) {
      this.#options.clearDraft({ preserveIntent: Boolean(executionIntentId) });
      this.#options.clearLanding();
      const appended = this.#options.appendUser(content);
      if (appended) submittedUserMessage = appended;
      this.#options.refreshContext();
    }
    const startup = !mediaCommand ? this.#options.beginStartup?.(sessionId, executionIntentId) : undefined;
    const retryable = !existingUserMessage && !mediaCommand && this.#matchesRetryableRun(sessionId, content, settings, attachments)
      ? this.#retryableRun
      : undefined;
    if (!retryable && !mediaCommand) this.#retryableRun = undefined;
    let browserContext = retryable?.browserContext;
    if (!retryable && !queued?.detached && !mediaCommand && this.#options.browserContext) {
      startup?.stage("Preparing browser context");
      try {
        browserContext = await this.#options.browserContext();
      } catch (error) {
        this.#options.showError(`Browser access is unavailable: ${this.#options.errorMessage(error)}`);
      }
      if (this.#options.isSessionCurrent?.(sessionId) === false) { this.#recoverAbandonedDraft(sessionId, submittedUserMessage, content); return; }
    }
    // Media generation consumes only modalities its command can reference;
    // unrelated files stay staged for the next regular message.
    const uploadable = mediaCommand
      ? attachments.filter((attachment) => mediaCommand === "video"
        ? attachment.kind === "image" || attachment.kind === "video" || attachment.kind === "audio"
        : mediaCommand === "image" && attachment.kind === "image")
      : attachments;
    const uploaded: UploadedAttachment[] = retryable ? [...retryable.uploaded] : [];
    if (!retryable) {
      if (uploadable.length) startup?.stage("Uploading attachments");
      for (const attachment of uploadable) {
        try {
          const artifact = await this.#options.uploadAttachment(sessionId, attachment);
          uploaded.push({ artifact, attachment });
          if (this.#options.isSessionCurrent?.(sessionId) === false) {
            await this.#discardUploads(sessionId, uploaded);
            this.#recoverAbandonedDraft(sessionId, submittedUserMessage, content);
            return;
          }
        } catch (error) {
          startup?.fail(this.#options.errorMessage(error));
          await this.#discardUploads(sessionId, uploaded);
          submittedUserMessage?.closest("article")?.remove();
          if (!existingUserMessage && this.#options.isSessionCurrent?.(sessionId) !== false) this.#restoreSubmissionDraft(draft);
          this.#options.showError(this.#options.errorMessage(error));
          return;
        }
      }
    }

    // Media commands skip the LLM entirely: the command is sent as a normal
    // chat message and an inline media creation card opens below it where the
    // user reviews the prompt and parameters. Confirming submits the job
    // straight to the media pipeline so no model can refuse a tool call.
    if (mediaCommand) {
      const mediaAttachments = (existingUserMessage
        ? this.#options.messageAttachments(existingUserMessage)
        : uploaded.map(messageAttachment)).filter((attachment) => {
          const modality = attachmentModality(attachment);
          return mediaCommand === "image" ? modality === "image" : mediaCommand === "video" && modality !== undefined;
        });
      const refs = mediaAttachments.map((attachment): MediaGenerationReference => ({
        artifactId: attachment.id, modality: attachmentModality(attachment)!,
      }));
      const referenceNames = mediaAttachments.map((attachment, index) => attachment.name.trim() || `Reference ${index + 1}`);
      const displayContent = `/${mediaCommand}${content ? ` ${content}` : ""}`;
      const mediaOperation: MediaGenerationOperation | undefined = mediaCommand === "image" && refs.length > 0
        ? "edit"
        : mediaCommand === "video" && refs.length === 1 && refs[0]?.modality === "image"
          ? "animate"
          : mediaCommand === "video" && (refs.length > 1 || refs[0]?.modality === "video" || refs[0]?.modality === "audio")
            ? "reference"
            : undefined;
      const retryableMedia = this.#retryableMediaMessage?.sessionId === sessionId
        && this.#retryableMediaMessage.displayContent === displayContent
        ? this.#retryableMediaMessage
        : undefined;
      if (!retryableMedia) this.#retryableMediaMessage = undefined;
      const clientMessageId = retryableMedia?.clientMessageId ?? crypto.randomUUID();
      let durableMediaMessageId = persistedMessageId;
      if (!existingUserMessage) {
        try {
          const referenceIds = mediaAttachments.map(({ id }) => id);
          durableMediaMessageId = referenceIds.length
            ? await this.#options.persistUserMessage(sessionId, displayContent, clientMessageId, referenceIds)
            : await this.#options.persistUserMessage(sessionId, displayContent, clientMessageId);
        }
        catch (error) {
          this.#retryableMediaMessage = { sessionId, displayContent, clientMessageId };
          await this.#discardUploads(sessionId, uploaded);
          this.#restoreSubmissionDraft(draft);
          this.#options.showError(this.#options.errorMessage(error));
          return;
        }
      }
      if (this.#options.isSessionCurrent?.(sessionId) === false) return;
      this.#retryableMediaMessage = undefined;
      this.#retryableRun = undefined;
      this.#options.detachIntent?.(executionIntentId);
      // Keep submitted references staged until the actual media-job request is
      // accepted. If the review card is cancelled or admission fails, the user
      // can retry without finding and attaching the source image again.
      if (!existingUserMessage && !queued?.detached) this.#options.clearDraft({ preserveIntent: Boolean(executionIntentId) });
      this.#options.clearLanding();
      if (!existingUserMessage) {
        const messageAttachments = uploaded.map(messageAttachment);
        const message = messageAttachments.length ? this.#options.appendUser(displayContent, messageAttachments) : this.#options.appendUser(displayContent);
        if (message && durableMediaMessageId) (message.closest<HTMLElement>("article.message.user") ?? message).dataset.transcriptId = durableMediaMessageId;
      }
      if (displayContent && !existingUserMessage) this.#options.pushHistory(displayContent);
      this.#options.addTokenEstimate(displayContent);
      this.#options.refreshContext();
      const mediaJobRequestId = crypto.randomUUID();
      let submitting = false;
      let accepted = false;
      let cancelled = false;
      this.#options.showMediaCreation({
        modality: mediaCommand,
        ...(mediaOperation ? { operation: mediaOperation } : {}),
        prompt: content || DEFAULT_MEDIA_PROMPTS[mediaCommand],
        refs,
        ...(referenceNames.length ? { referenceNames } : {}),
        ...(this.#options.requestMediaPromptProposal ? { requestProposal: this.#options.requestMediaPromptProposal } : {}),
        onCancel: () => { cancelled = true; queued?.onRejected(); void this.#options.releaseIntent?.(executionIntentId); },
        submit: async (params) => {
          if (submitting || accepted) return;
          if (cancelled) throw staleConversationError();
          submitting = true;
          try {
            if (this.#options.isSessionCurrent?.(sessionId) === false) throw staleConversationError();
            if (executionIntentId && this.#options.waitForIntent) await this.#options.waitForIntent(executionIntentId);
            if (cancelled || this.#options.isSessionCurrent?.(sessionId) === false) throw staleConversationError();
            const submissionRefs = mediaReferencesForOperation(refs, mediaOperation, params.sourceReferenceIndex);
            const job = await this.#options.submitMedia({
              routeId: mediaCommand,
              clientRequestId: mediaJobRequestId,
              modality: mediaCommand,
              ...(mediaOperation ? { operation: mediaOperation } : {}),
              prompt: params.prompt,
              ...(params.promptProvenance ? { promptProvenance: params.promptProvenance } : {}),
              sessionId,
              ...(executionIntentId ? { executionIntentId } : {}),
              ...(params.size ? { size: params.size } : {}),
              ...(params.seed !== undefined ? { seed: params.seed } : {}),
              ...(params.negativePrompt ? { negativePrompt: params.negativePrompt } : {}),
              ...(params.lyrics ? { lyrics: params.lyrics } : {}),
              ...(params.durationSeconds !== undefined ? { durationSeconds: params.durationSeconds } : {}),
              ...(params.fps !== undefined ? { fps: params.fps } : {}),
              ...(submissionRefs.length > 0 ? { refs: submissionRefs } : {}),
            });
            accepted = true;
            this.#options.retireIntent?.(executionIntentId);
            queued?.onAccepted();
            if (this.#options.isSessionCurrent?.(sessionId) === false) return;
            // This job now durably owns the captured references. Consume only
            // that original snapshot: anything attached while the review card
            // was open belongs to the next message and must remain staged.
            if (uploadable.length > 0) this.#options.consumeAttachments(uploadable);
            this.#options.onMediaJobSubmitted(job.id, mediaCommand);
          } catch (error) {
            if (!(error instanceof Error && error.name === "AbortError") && this.#options.isSessionCurrent?.(sessionId) !== false) this.#options.showError(this.#options.errorMessage(error));
            throw error;
          } finally {
            submitting = false;
          }
        },
      });
      return;
    }

    // Move the user's turn out of the composer before model preparation. The
    // following persistence request is the send boundary; run creation only
    // controls the assistant's response.
    if (submittedUserMessage && uploaded.length > 0) {
      const messageAttachments = uploaded.map(messageAttachment);
      this.#options.replaceUserAttachments?.(submittedUserMessage, messageAttachments);
    }
    const clientRequestId = queued?.clientRequestId ?? retryable?.clientRequestId ?? crypto.randomUUID();
    const retryState: RetryableRunSubmission = { sessionId, content, settings: { ...settings }, attachments: [...attachments], uploaded: [...uploaded], clientRequestId, ...(browserContext ? { browserContext } : {}) };
    let durableMessageId = persistedMessageId;
    if (!durableMessageId) {
      startup?.stage("Saving message");
      try {
        durableMessageId = await this.#options.persistUserMessage(sessionId, content, clientRequestId, uploaded.map(({ artifact }) => artifact.id), true, { model: settings.routeId, effort: settings.effort, max_tokens: settings.maxTokens, temperature: settings.temperature, accessMode: settings.accessMode });
      } catch (error) {
        startup?.fail(this.#options.errorMessage(error));
        submittedUserMessage?.closest("article")?.remove();
        if (!queued?.detached && this.#options.isSessionCurrent?.(sessionId) !== false) this.#restoreSubmissionDraft({ content });
        this.#retryableRun = retryState;
        queued?.onRejected();
        void this.#options.releaseIntent?.(executionIntentId);
        if (isActiveRunConflict(error) && this.#options.onActiveRunConflict) {
          // The text is back in the composer; show the running reply instead
          // of a failure so the user can send once it finishes.
          this.#options.onActiveRunConflict(sessionId);
          return;
        }
        this.#options.showError(this.#options.errorMessage(error));
        return;
      }
    }
    this.#retryableRun = undefined;
    if (submittedUserMessage && durableMessageId) {
      const article = submittedUserMessage.closest<HTMLElement>("article.message.user") ?? submittedUserMessage;
      article.dataset.transcriptId = durableMessageId;
    }
    if (attachments.length > 0) this.#options.consumeAttachments(attachments);
    if (!queued?.detached && !existingUserMessage && this.#options.isSessionCurrent?.(sessionId) !== false) {
      if (content) this.#options.pushHistory(content);
      this.#options.addTokenEstimate(content);
      this.#options.refreshContext();
    }
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      try {
        this.#options.retireIntent?.(executionIntentId);
        queued?.onAccepted();
        // The run is durable even if its creation response arrived after the
        // user selected another chat. In that case transcript replay owns the
        // old chat's UI and this callback must not touch the new conversation.
        if (this.#options.isSessionCurrent?.(sessionId) !== false) {
          this.#options.clearLanding();
          if (!existingUserMessage && !submittedUserMessage && queued?.detached) {
            const messageAttachments = uploaded.map(messageAttachment);
            if (messageAttachments.length) this.#options.appendUser(content, messageAttachments);
            else this.#options.appendUser(content);
          }
          this.#options.refreshContext();
        }
      } finally {
        // Once admission succeeds, other independent media submissions may
        // use the composer while the agent continues following the run.
        releaseAdmission();
      }
    };
    try {
      if (executionIntentId && this.#options.waitForIntent) { startup?.stage("Reserving model execution"); await this.#options.waitForIntent(executionIntentId); }
      await this.#options.startRun({
        model: settings.routeId,
        effort: settings.effort,
        max_tokens: settings.maxTokens,
        temperature: settings.temperature,
        sessionId,
        accessMode: settings.accessMode,
        clientRequestId,
        ...(executionIntentId ? { executionIntentId } : {}),
        ...(browserContext ? { browserContext } : {}),
        ...(durableMessageId ? { persistedMessageId: durableMessageId } : {}),
        messages: [{ role: "user", content }],
      }, accept);
    } catch (error) {
      startup?.fail(this.#options.errorMessage(error));
      this.#options.showError(this.#options.errorMessage(error));
    } finally {
      if (!accepted) queued?.onRejected();
      if (!accepted) void this.#options.releaseIntent?.(executionIntentId);
    }
  }

  async steer(content: string): Promise<void> {
    const runId = this.#options.runId();
    if (!content || !runId) return;
    this.#options.clearDraft();
    this.#options.resetWarmup();
    this.#options.refreshContext();
    this.#options.refreshControls();
    const row = this.#options.appendSteer(content);
    this.#options.pushHistory(content);
    this.#options.addTokenEstimate(content);
    this.#options.refreshContext();
    try { await this.#options.steerRun(content); }
    catch {
      row.remove();
      this.#options.setDraft(content);
    }
  }

  #matchesRetryableRun(
    sessionId: string,
    content: string,
    settings: PromptRunSettings,
    attachments: readonly PastedAttachment[],
  ): boolean {
    const retryable = this.#retryableRun;
    if (!retryable || retryable.sessionId !== sessionId || retryable.content !== content) return false;
    if (retryable.settings.routeId !== settings.routeId
      || retryable.settings.effort !== settings.effort
      || retryable.settings.maxTokens !== settings.maxTokens
      || retryable.settings.temperature !== settings.temperature
      || retryable.settings.accessMode !== settings.accessMode) return false;
    return retryable.attachments.length === attachments.length
      && retryable.attachments.every((attachment, index) => attachment === attachments[index]);
  }

  async #discardUploads(sessionId: string, uploaded: readonly UploadedAttachment[]): Promise<void> {
    await Promise.allSettled(uploaded.map(({ artifact }) => this.#options.discardUploadedAttachment(sessionId, artifact.id)));
  }

  /** The draft was cleared for an optimistic send that never reached the host
   * because the user left the chat; hand the text back to that chat's draft. */
  #recoverAbandonedDraft(sessionId: string, submittedUserMessage: HTMLElement | undefined, content: string): void {
    if (!submittedUserMessage) return;
    submittedUserMessage.closest("article")?.remove();
    this.#options.recoverDraft?.(sessionId, content);
  }

  #restoreSubmissionDraft(submission: ComposerSubmission): void {
    const recovered = mergeDraftText(submissionText(submission), submissionText(this.#options.draft()));
    if (recovered) this.#options.setDraft(recovered);
    this.#options.refreshContext();
    this.#options.refreshControls();
  }
}

function mediaReferencesForOperation(
  refs: readonly MediaGenerationReference[],
  operation: MediaGenerationOperation | undefined,
  sourceReferenceIndex: number | undefined,
): MediaGenerationReference[] {
  if ((operation !== "edit" && operation !== "animate") || refs.length === 0) return [...refs];
  const explicit = refs.findIndex((ref) => ref.role === "source");
  const selected = Number.isSafeInteger(sourceReferenceIndex) && sourceReferenceIndex !== undefined
    ? Math.min(refs.length - 1, Math.max(0, sourceReferenceIndex))
    : explicit >= 0 ? explicit : 0;
  // Preserve the legacy one-reference wire shape; the host already infers the
  // first reference as the source. Explicit roles are still emitted for
  // multi-reference edits (where the canvas choice is meaningful).
  if (refs.length === 1 && selected === 0 && explicit < 0) return [...refs];
  return refs.map((ref, index) => ({ ...ref, role: index === selected ? "source" : "context" }));
}

function staleConversationError(): Error {
  return Object.assign(new Error("Conversation changed before the request completed"), { name: "AbortError" });
}

function titleFrom(content: string): string {
  return content.split(/\r?\n/, 1)[0]!.trim().slice(0, 80) || "New chat";
}

function submissionText(submission: ComposerSubmission): string {
  if (!submission.mediaCommand) return contentWithReferences(submission);
  return `/${submission.mediaCommand}${submission.content ? ` ${submission.content}` : ""}`;
}

function contentWithReferences(submission: ComposerSubmission): string {
  const references = serializeComposerReferences(submission.references ?? []);
  return [references, submission.content].filter(Boolean).join("\n");
}

function pendingSubmissionKey(submission: ComposerSubmission, existingUserMessage: HTMLElement | undefined, persistedMessageId: string | undefined): string {
  return JSON.stringify([submission.content.trim(), submission.mediaCommand ?? "", persistedMessageId ?? "", Boolean(existingUserMessage)]);
}

function mergeDraftText(first: string, second: string): string {
  const left = first.trim();
  const right = second.trim();
  if (!left) return right;
  if (!right || left === right || left.endsWith(`\n\n${right}`)) return left;
  if (right.startsWith(`${left}\n\n`)) return right;
  return `${left}\n\n${right}`;
}

function messageAttachment(uploaded: UploadedAttachment): MessageAttachment {
  return {
    id: uploaded.artifact.id,
    name: uploaded.artifact.name ?? uploaded.attachment.name,
    mimeType: uploaded.artifact.mimeType ?? uploaded.attachment.mimeType,
    kind: uploaded.artifact.kind ?? uploaded.attachment.kind,
    ...(uploaded.artifact.byteSize !== undefined ? { byteSize: uploaded.artifact.byteSize } : {}),
    ...(uploaded.attachment.dataUrl ? { dataUrl: uploaded.attachment.dataUrl } : {}),
  };
}

function attachmentModality(attachment: MessageAttachment): MediaModality | undefined {
  for (const value of [attachment.kind, attachment.mimeType.split("/", 1)[0]]) {
    if (value === "image" || value === "video" || value === "audio") return value;
  }
  return undefined;
}
