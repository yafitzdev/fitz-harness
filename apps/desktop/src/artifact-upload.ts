import { inferMimeTypeFromFilename } from "@fitz/media";
import { attachmentKind, attachmentLimit, formatAttachmentLimit } from "./ui/chat/attachment-policy.js";

export type ArtifactUploadPayload = { sessionId: string; name: string; mimeType: string } &
  ({ path: string; bytes?: never } | { bytes: Uint8Array; path?: never });

/** File metadata works equally for disk, clipboard, generated and restored Files. */
export function artifactFileMetadata(file: Pick<File, "name" | "type">): { name: string; mimeType: string } {
  const mimeType = (file.type || inferMimeTypeFromFilename(file.name)).split(";")[0]!.trim().toLowerCase();
  const extensions: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp", "image/svg+xml": "svg", "application/pdf": "pdf" };
  const name = file.name.split(/[\\/]/).pop()?.trim().replace(/[\u0000-\u001f\u007f]/g, "_").slice(-255)
    || `attachment.${extensions[mimeType] ?? "bin"}`;
  return { name, mimeType };
}

export function validateArtifactUploadMetadata(input: { sessionId: unknown; name: unknown; mimeType: unknown }): { sessionId: string; name: string; mimeType: string } {
  const bounded = (value: unknown, label: string, maximum: number) => {
    if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`${label} is invalid`);
    return value.trim();
  };
  const sessionId = bounded(input.sessionId, "Session ID", 200);
  const name = bounded(input.name, "Artifact name", 255);
  const mimeType = bounded(input.mimeType, "Artifact MIME type", 200).toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mimeType)) throw new TypeError("Artifact MIME type is invalid");
  return { sessionId, name, mimeType };
}

export function validateArtifactUploadSize(size: number, mimeType: string): void {
  const kind = attachmentKind(mimeType);
  const limit = attachmentLimit(kind);
  if (!Number.isSafeInteger(size) || size <= 0) throw new TypeError("The attached file is empty or has an invalid size");
  if (size > limit) throw new TypeError(`Attached ${kind} is too large (max ${formatAttachmentLimit(limit)})`);
}

/** Preserve streaming for disk files; only pathless Files are read into bounded
 * bytes. DOM Files never cross IPC and no temporary disk copy is necessary. */
export async function prepareArtifactUpload(sessionId: string, file: File, getPathForFile: (file: File) => string): Promise<ArtifactUploadPayload> {
  if (!file || typeof file.arrayBuffer !== "function") throw new TypeError("An attached File is required");
  const metadata = validateArtifactUploadMetadata({ sessionId, ...artifactFileMetadata(file) });
  validateArtifactUploadSize(file.size, metadata.mimeType);
  const path = getPathForFile(file);
  if (path) return { ...metadata, path };
  const bytes = new Uint8Array(await file.arrayBuffer());
  validateArtifactUploadSize(bytes.byteLength, metadata.mimeType);
  if (bytes.byteLength !== file.size) throw new Error("The attached file could not be read completely");
  return { ...metadata, bytes };
}
