import { describe, expect, it } from "vitest";
import { SecurityService } from "@fitz/security";
import { SqliteStore } from "@fitz/storage";
import { WebInviteService } from "./web-invites.js";

describe("web invites", () => {
  it("issues a single consumer device once and invalidates replaced links", () => {
    const store = SqliteStore.memory();
    const security = new SecurityService(store, "web-invite-test-pepper");
    const user = security.createUser("Friend", "consumer");
    const invites = new WebInviteService(store, security);
    const old = invites.create(user.id);
    const current = invites.create(user.id);
    expect(invites.redeem(old.code)).toBeUndefined();
    const redeemed = invites.redeem(current.code);
    expect(redeemed?.userId).toBe(user.id);
    expect(security.authenticate(`Bearer ${redeemed?.token}`)?.user.id).toBe(user.id);
    expect(invites.redeem(current.code)).toBeUndefined();
    expect(store.listDevices(user.id)).toHaveLength(1);
  });

  it("rejects expired links and users that are no longer active consumers", () => {
    const store = SqliteStore.memory();
    const security = new SecurityService(store, "web-invite-test-pepper");
    const user = security.createUser("Friend", "consumer");
    let now = 1_000;
    const invites = new WebInviteService(store, security, () => now);
    const expired = invites.create(user.id);
    now += 10 * 60_000;
    expect(invites.redeem(expired.code)).toBeUndefined();
    const disabled = invites.create(user.id);
    security.updateUser(user.id, { status: "disabled" });
    expect(invites.redeem(disabled.code)).toBeUndefined();
    expect(() => invites.create(user.id)).toThrow("active consumer");
  });
});
