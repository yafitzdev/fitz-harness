import type { MediaModality } from "@fitz/protocol";
import type { ComposerSubmission } from "./composer.js";

/** Normalize every entry point, including restored drafts and inline edits. */
export function normalizeMediaSubmission(input: string | ComposerSubmission): ComposerSubmission {
  const submission = typeof input === "string" ? { content: input } : input;
  if (submission.mediaCommand) return submission;
  const match = /^\s*\/(image|video|audio)(?:\s+|$)/i.exec(submission.content);
  return match ? { ...submission, content: submission.content.slice(match[0].length), mediaCommand: match[1]!.toLowerCase() as MediaModality } : submission;
}
