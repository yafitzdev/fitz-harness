/**
 * Short-lived declarations of work the user is likely to submit next.
 *
 * Intents are deliberately not transcript messages or durable jobs. They let
 * the host prepare resources early and are adopted by a real domain job when
 * that job is admitted. The envelope stays small; type-specific payloads are
 * validated by the host intent handler that owns the type.
 */
export type ExecutionIntentSource = "composer" | "tool" | "system";
export type ExecutionIntentPriority = "background" | "foreground" | "committed";
export type ExecutionIntentStatus =
  | "declared"
  | "queued"
  | "preparing"
  | "ready"
  | "adopted"
  | "not_required"
  | "cancelled"
  | "expired"
  | "failed";

export const EXECUTION_INTENT_STATUSES: readonly ExecutionIntentStatus[] = [
  "declared",
  "queued",
  "preparing",
  "ready",
  "adopted",
  "not_required",
  "cancelled",
  "expired",
  "failed",
];

export interface ExecutionIntentRequest {
  /** Client-generated stable identity. Repeating a declaration is idempotent. */
  id: string;
  /** Registered handler type, for example `media.generate` or `chat.generate`. */
  type: string;
  payload?: Readonly<Record<string, unknown>>;
  sessionId?: string;
  source?: ExecutionIntentSource;
  priority?: ExecutionIntentPriority;
  /** Desired reservation lifetime. The host applies bounded policy limits. */
  ttlMs?: number;
}

export interface ExecutionIntentRecord {
  id: string;
  type: string;
  payload: Readonly<Record<string, unknown>>;
  source: ExecutionIntentSource;
  priority: ExecutionIntentPriority;
  status: ExecutionIntentStatus;
  sessionId?: string;
  ownerUserId?: string;
  routeId?: string;
  recipeId?: string;
  requestId?: string;
  expiresAt?: string;
  declaredAt: string;
  updatedAt: string;
  preparingAt?: string;
  readyAt?: string;
  adoptedAt?: string;
  error?: string;
}
