import { createHash, randomBytes } from "node:crypto";
import type { SecurityService } from "@fitz/security";
import type { SqliteStore } from "@fitz/storage";

const INVITE_TTL_MS = 10 * 60_000;
const MAX_PENDING_INVITES = 100;

interface PendingInvite { userId: string; expiresAt: number }

/** Short-lived, single-use invitations. Only a digest is retained, and a host
 * restart invalidates outstanding links rather than extending their lifetime. */
export class WebInviteService {
  readonly #pending = new Map<string, PendingInvite>();

  constructor(
    private readonly store: SqliteStore,
    private readonly security: SecurityService,
    private readonly now: () => number = Date.now,
  ) {}

  create(userId: string): { code: string; expiresAt: string } {
    const user = this.store.getUser(userId);
    if (!user || user.role !== "consumer" || user.status !== "active") {
      throw new Error("A web invite requires an active consumer user");
    }
    this.#prune();
    // Reissuing a link invalidates the previous one for that user.
    for (const [digest, invite] of this.#pending) if (invite.userId === userId) this.#pending.delete(digest);
    if (this.#pending.size >= MAX_PENDING_INVITES) throw new Error("Too many pending web invites");
    const code = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + INVITE_TTL_MS;
    this.#pending.set(digest(code), { userId, expiresAt });
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  redeem(code: unknown): { token: string; userId: string } | undefined {
    if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) return undefined;
    this.#prune();
    const key = digest(code);
    const invite = this.#pending.get(key);
    if (!invite) return undefined;
    this.#pending.delete(key); // Claim atomically before issuing a credential.
    const user = this.store.getUser(invite.userId);
    if (!user || user.role !== "consumer" || user.status !== "active") return undefined;
    const issued = this.security.issueDevice(user.id, "Web Browser");
    this.security.audit("device.issued", user.id, "device", issued.device.id, { source: "web-invite" });
    return { token: issued.token, userId: user.id };
  }

  #prune(): void {
    const now = this.now();
    for (const [digest, invite] of this.#pending) if (invite.expiresAt <= now) this.#pending.delete(digest);
  }
}

function digest(code: string): string { return createHash("sha256").update(code).digest("hex"); }
