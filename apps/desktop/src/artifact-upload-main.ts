import { createReadStream, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { validateArtifactUploadMetadata, validateArtifactUploadSize } from "./artifact-upload.js";

/** Validate renderer-supplied bytes independently of the preload preflight. */
export function artifactUploadSource(input: unknown): { sessionId: string; name: string; mimeType: string; size: number; body: BodyInit; dispose: () => void } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Artifact upload must be an object");
  const value = input as Record<string, unknown>;
  const metadata = validateArtifactUploadMetadata({ sessionId: value.sessionId, name: value.name, mimeType: value.mimeType });
  if ((value.path !== undefined) === (value.bytes !== undefined)) throw new TypeError("Artifact upload must contain either a path or bytes");
  if (value.path !== undefined) {
    if (typeof value.path !== "string" || !isAbsolute(value.path) || value.path.includes("\0")) throw new TypeError("A valid absolute local path is required");
    const stat = statSync(value.path);
    if (!stat.isFile()) throw new TypeError("The selected artifact is not a file");
    validateArtifactUploadSize(stat.size, metadata.mimeType);
    const stream = createReadStream(value.path);
    return { ...metadata, size: stat.size, body: stream as unknown as BodyInit, dispose: () => stream.destroy() };
  }
  if (!(value.bytes instanceof Uint8Array)) throw new TypeError("Artifact upload bytes must be binary data");
  validateArtifactUploadSize(value.bytes.byteLength, metadata.mimeType);
  const bytes = Buffer.from(value.bytes.buffer, value.bytes.byteOffset, value.bytes.byteLength);
  return { ...metadata, size: bytes.byteLength, body: bytes as unknown as BodyInit, dispose: () => {} };
}
