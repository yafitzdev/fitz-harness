import { inferMimeTypeFromFilename } from "@fitz/media";
import { MEDIA_REFERENCE_MAX_BYTES } from "@fitz/protocol";

export type AttachmentKind = "image" | "video" | "audio" | "pdf" | "file";

/** Shared limits and classification keep normal sends and edited sends
 * behaviorally identical. */
export function attachmentKind(mimeType: string, name = ""): AttachmentKind {
  const resolved = mimeType || inferMimeTypeFromFilename(name);
  if (resolved.startsWith("image/")) return "image";
  if (resolved.startsWith("video/")) return "video";
  if (resolved.startsWith("audio/")) return "audio";
  if (resolved === "application/pdf") return "pdf";
  return "file";
}

export function attachmentLimit(kind: AttachmentKind): number {
  return kind === "image" || kind === "video" || kind === "audio" ? MEDIA_REFERENCE_MAX_BYTES[kind] : 5_000_000;
}

export function formatAttachmentLimit(bytes: number): string { return `${bytes / 1_000_000} MB`; }
