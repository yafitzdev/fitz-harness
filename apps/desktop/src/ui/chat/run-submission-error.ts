import { HostRequestError } from "../../client-error.js";

/** HTTP statuses where the host did not create (or may still be creating) the
 * run and the same idempotent request is safe to send again. */
const RETRYABLE_STATUSES = new Set([408, 425, 429]);

/** Run creation is idempotent by clientRequestId, so lost responses, timeouts,
 * a briefly unavailable host, queue back-pressure and server errors are
 * retried with the same identity. Only definite host refusals (validation,
 * auth, conflicts, contract mismatch) end the submission. */
export function isTerminalRunSubmissionError(error: unknown): boolean {
  if (error instanceof HostRequestError) return error.status < 500 && !RETRYABLE_STATUSES.has(error.status);
  return false;
}

/** The host refused because this chat already has a queued or running reply;
 * the right response is to follow that reply, not to show a failure. */
export function isActiveRunConflict(error: unknown): boolean {
  if (!(error instanceof HostRequestError) || error.status !== 409) return false;
  const text = `${error.payload.message} ${error.payload.detail ?? ""}`;
  return /reply in progress/i.test(text);
}
