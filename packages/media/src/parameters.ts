import type { MediaGenerationParams, MediaGenerationReference, MediaReferenceRole } from "@fitz/protocol";

/**
 * Validates provider-independent media parameters at the domain boundary.
 * Recipe-specific upper bounds are applied later by the media coordinator;
 * these checks reject values that are nonsensical for every provider.
 */
export function validateMediaGenerationParams(params: MediaGenerationParams): MediaGenerationParams {
  const prompt = params.prompt.trim();
  if (!prompt) throw new TypeError("prompt must not be empty");
  const lyrics = params.lyrics?.trim();
  const normalized = normalizeMediaReferences({ ...params, prompt, ...(params.lyrics !== undefined ? { lyrics: lyrics ?? "" } : {}) });
  if (normalized.size !== undefined) {
    const match = /^(\d+)[xX](\d+)$/.exec(normalized.size.trim());
    const width = match ? Number(match[1]) : NaN;
    const height = match ? Number(match[2]) : NaN;
    if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
      throw new TypeError("size must be a positive WxH resolution");
    }
    normalized.size = `${width}x${height}`;
  }
  const refs = normalized.refs;
  if ((normalized.operation === "edit" || normalized.operation === "animate") && !refs?.length) {
    throw new TypeError(`${normalized.operation} operation requires a source image reference`);
  }
  if (normalized.operation === "edit" || normalized.operation === "animate") {
    const sourceCount = refs?.filter((reference) => reference.role === "source").length ?? 0;
    if (sourceCount !== 1) throw new TypeError(`${normalized.operation} operation requires exactly one source reference`);
  }
  if (normalized.operation === "animate" && refs?.length !== 1) {
    throw new TypeError("animate operation requires exactly one source image reference");
  }
  if (normalized.operation === "reference" && !refs?.length) {
    throw new TypeError("reference operation requires at least one media reference");
  }
  if (normalized.operation === "reference" && refs?.some((reference) => reference.role === "source")) {
    throw new TypeError("reference operation accepts context references, not a source reference");
  }
  if (!normalized.operation && refs?.length) {
    throw new TypeError("media references require an explicit operation");
  }
  if (normalized.operation === "generate" && refs?.length) {
    throw new TypeError("generate operation cannot include media references");
  }

  positiveFinite(normalized.durationSeconds, "durationSeconds");
  positiveFinite(normalized.fps, "fps");
  positiveInteger(normalized.steps, "steps");
  nonNegativeFinite(normalized.guidance, "guidance");
  finiteInteger(normalized.seed, "seed");

  return normalized;
}

/** Normalize reference roles once at the protocol boundary.  This keeps
 * source-vs-context semantics identical for local engines, cloud providers,
 * agent tools, and the desktop composer while remaining backwards compatible
 * with callers that still send an ordered `refs` array. */
export function normalizeMediaReferences(params: MediaGenerationParams): MediaGenerationParams {
  if (!params.refs?.length) return params;
  const operation = params.operation;
  const explicitSource = operation === "edit" || operation === "animate"
    ? params.refs.some((reference) => reference.role === "source")
    : false;
  const inferFirstSource = (operation === "edit" || operation === "animate") && !explicitSource;
  const refs = params.refs.map((reference, index): MediaGenerationReference => ({
    ...reference,
    ...(reference.role
      ? { role: reference.role }
      : { role: inferFirstSource && index === 0 ? "source" as MediaReferenceRole : "context" as MediaReferenceRole }),
  }));
  if (operation === "edit" || operation === "animate") {
    const sourceIndex = refs.findIndex((reference) => reference.role === "source");
    if (sourceIndex >= 0 && sourceIndex !== 0) {
      const source = refs[sourceIndex]!;
      return { ...params, refs: [source, ...refs.slice(0, sourceIndex), ...refs.slice(sourceIndex + 1)] };
    }
  }
  return { ...params, refs };
}

function positiveFinite(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
}

function nonNegativeFinite(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
}

function positiveInteger(value: number | undefined, name: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
    throw new TypeError(`${name} must be a positive integer`);
  }
}

function finiteInteger(value: number | undefined, name: string): void {
  if (value !== undefined && !Number.isSafeInteger(value)) {
    throw new TypeError(`${name} must be an integer`);
  }
}
