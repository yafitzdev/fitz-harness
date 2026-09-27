import { randomUUID } from "node:crypto";
import type {
  MediaPromptProposal,
  MediaPromptProposalRequest,
  MediaModality,
  MediaGenerationOperation,
  InferenceRequest,
} from "@fitz/protocol";
import type { InferenceScheduler, ResolvedRoute } from "@fitz/inference-core";

export interface MediaPromptProposalServiceOptions {
  scheduler: InferenceScheduler;
  /** The user-configured fast slot. This is a route role, not a model id. */
  routeId?: string;
  resolveFastRoute?: (ownerUserId?: string) => ResolvedRoute;
  timeoutMs?: number;
}

/**
 * Host-owned prompt proposal stage for media composition. It deliberately
 * never mutates a generation request: callers decide whether to use the
 * returned proposal, and engines only receive the selected prompt.
 */
export class MediaPromptProposalService {
  readonly #scheduler: InferenceScheduler;
  readonly #routeId: string;
  readonly #resolveFastRoute: ((ownerUserId?: string) => ResolvedRoute) | undefined;
  readonly #timeoutMs: number;

  constructor(options: MediaPromptProposalServiceOptions) {
    this.#scheduler = options.scheduler;
    this.#routeId = options.routeId ?? "fast";
    this.#resolveFastRoute = options.resolveFastRoute;
    this.#timeoutMs = options.timeoutMs ?? 20_000;
  }

  async propose(request: MediaPromptProposalRequest, externalSignal?: AbortSignal, ownerUserId?: string): Promise<MediaPromptProposal | undefined> {
    const originalPrompt = request.prompt.trim();
    if (!originalPrompt) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Prompt proposal timed out")), this.#timeoutMs);
    const onAbort = () => controller.abort(externalSignal?.reason ?? abortError());
    if (externalSignal?.aborted) onAbort();
    else externalSignal?.addEventListener("abort", onAbort, { once: true });
    try {
      const input: Omit<InferenceRequest, "id" | "routeId"> = {
        messages: [
          { role: "system", content: proposalSystemPrompt(request.modality, request.operation, request.refs?.length ?? 0) },
          { role: "user", content: originalPrompt },
        ],
        maxTokens: 1_200,
        // A little sampling helps the rewriter add useful visual detail. Keep
        // it low enough that explicit user intent remains stable.
        temperature: 0.35,
        chatTemplateKwargs: { enable_thinking: false, preserve_thinking: false },
      };
      const resolved = this.#resolveFastRoute?.(ownerUserId);
      const stream = resolved
        ? this.#scheduler.enqueueResolved(this.#routeId, resolved.recipe.id, input, controller.signal, { priority: "background", label: "media prompt proposal" })
        : this.#scheduler.enqueue(this.#routeId, input, controller.signal, { priority: "background", label: "media prompt proposal" });
      let text = "";
      for await (const delta of stream) {
        if (delta.text) text += delta.text;
        if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
      }
      const proposedPrompt = parseProposal(text, originalPrompt);
      if (!proposedPrompt || proposedPrompt === originalPrompt) return undefined;
      return {
        id: randomUUID(),
        modality: request.modality,
        ...(request.operation ? { operation: request.operation } : {}),
        originalPrompt,
        proposedPrompt,
        rewriterRouteId: this.#routeId,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      // Proposal generation is deliberately fail-soft. A missing/failed fast
      // route must never block media creation or surface a noisy toast.
      if (isAbort(error) || externalSignal?.aborted) return undefined;
      return undefined;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    }
  }
}

function proposalSystemPrompt(modality: MediaModality, operation: MediaGenerationOperation | undefined, referenceCount: number): string {
  const action = operation === "edit"
    ? "an image edit: preserve everything the user did not ask to change"
    : operation === "animate"
      ? "an animation: describe motion, timing, camera behavior, and continuity while preserving the source"
      : operation === "reference"
        ? "a reference-conditioned media request: explain how the supplied references should influence the result"
        : `${modality} generation`;
  const references = referenceCount > 0 ? ` There are ${referenceCount} attached reference input${referenceCount === 1 ? "" : "s"}; do not invent their contents.` : "";
  const modalityGuidance = modality === "image"
    ? "For images, add concrete composition or framing, lighting, materials or texture, environment, color or mood, and spatial relationships where they clarify the brief."
    : modality === "video"
      ? "For video, add subject motion, camera movement, timing or pacing, lighting, environment, and continuity details where they clarify the brief."
      : "For audio, add concrete instrumentation, arrangement, performance, structure, sonic character, and mix or ambience details where they clarify the brief.";
  return [
    "You are Fitz's senior media prompt director.",
    `Turn the user's brief into a production-ready prompt for ${action}.${references}`,
    "This is a substantive prompt expansion, not a grammar or punctuation correction.",
    "Preserve every explicit intent, named entity, subject count, exact visible text, quoted text, language, and requested style.",
    modalityGuidance,
    "Add two to five concrete, semantically useful execution details when the brief is short or underspecified. If it is already detailed, improve structure and specificity rather than merely swapping synonyms.",
    "You may clarify the requested concept with neutral craft details, but never invent new subjects, named entities, counts, plot events, brands, exact text, aspect ratios, seeds, durations, lyrics, or safety claims. Do not rewrite lyrics or quoted text.",
    "Never return a punctuation-only, capitalization-only, or synonym-only edit. The result should be clearly more useful to a capable media model while remaining faithful to the brief.",
    "For example, turn 'a woman in a cyberpunk environment with a glowing umbrella' into a prompt that adds a rain-slick neon street, cinematic waist-up framing, cyan and magenta rim light, translucent umbrella materials, and atmospheric depth without adding another subject or changing the requested action.",
    "Return only a JSON object with one string field named prompt. No markdown, explanation, or extra fields.",
  ].join(" ");
}

function parseProposal(raw: string, original: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const candidates = [trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "")];
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      if (!isRecord(value) || typeof value.prompt !== "string") continue;
      const prompt = value.prompt.trim();
      if (isUsableProposal(prompt, original)) return prompt;
    } catch { /* try the next extraction strategy */ }
  }
  // A few OpenAI-compatible providers ignore the JSON-only instruction. A
  // clean single-line response is still a useful proposal; reject obvious
  // explanatory wrappers rather than putting them in the media prompt.
  const plain = trimmed.replace(/^prompt\s*:\s*/i, "").trim();
  if (!plain.startsWith("{") && !plain.startsWith("[") && plain.length <= 32_000 && !/^(here(?:'s| is)|sure[,!:]?)/i.test(plain)) {
    return isUsableProposal(plain, original) ? plain : undefined;
  }
  return undefined;
}

/**
 * Suppress exact token-for-token echoes while allowing the fast slot to return
 * concise rewrites. The user is the final quality gate for a suggestion.
 */
function isUsableProposal(proposed: string, original: string): boolean {
  if (!proposed || proposed === original || proposed.length > 32_000) return false;
  const originalTokenStream = tokenize(original);
  const proposedTokenStream = tokenize(proposed);
  // A case/punctuation-only change is never a useful suggestion, including
  // for targeted edits where a concise prompt is otherwise acceptable.
  if (originalTokenStream.length === proposedTokenStream.length && originalTokenStream.every((token, index) => token === proposedTokenStream[index])) return false;
  // The fast slot is allowed to return a concise rewrite. The user sees the
  // proposal and decides whether it is useful; rejecting it here made the
  // suggestion card silently disappear for harmless additions such as an
  // opening article or a short framing hint.
  return true;
}

function tokenize(value: string): string[] {
  return value.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(): Error {
  const error = new Error("Prompt proposal request was cancelled");
  error.name = "AbortError";
  return error;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
