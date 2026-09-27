import { describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SecurityService } from "@fitz/security";
import { SqliteStore } from "@fitz/storage";
import { SharedHostGateway } from "@fitz/connectivity";
import { createHost } from "./create-app.js";
import type { HostingService } from "./hosting-service.js";

describe("hosted web UI", () => {
  it("serves only renderer assets and pairs a browser from the same loopback origin", async () => {
    const root = await mkdtemp(join(tmpdir(), "fitz-web-ui-"));
    mkdirSync(join(root, "renderer"), { recursive: true });
    mkdirSync(join(root, "ui", "chat"), { recursive: true });
    writeFileSync(join(root, "renderer", "index.html"), "<!doctype html><title>Fitz</title>");
    writeFileSync(join(root, "renderer", "styles.css"), "body { color: red; }");
    writeFileSync(join(root, "ui", "chat", "composer.css"), ".composer { color: red; }");
    writeFileSync(join(root, "renderer.js"), "window.loaded = true;");
    writeFileSync(join(root, "main.js"), "private desktop code");
    const store = SqliteStore.memory();
    const security = new SecurityService(store, "web-ui-test-pepper");
    const administrator = security.createUser("Local Administrator", "administrator");
    const runtime = createHost({ store, security, authMode: "required", webUiRoot: root });
    try {
      const page = await runtime.app.inject({ method: "GET", url: "/" });
      expect(page.statusCode).toBe(302);
      expect(page.headers.location).toBe("/renderer/index.html");
      const shell = await runtime.app.inject({ method: "GET", url: "/renderer/index.html" });
      expect(shell.statusCode).toBe(200);
      expect(shell.body).toContain("<title>Fitz</title>");
      expect((await runtime.app.inject({ method: "GET", url: "/ui/chat/composer.css" })).statusCode).toBe(200);
      expect((await runtime.app.inject({ method: "GET", url: "/renderer.js" })).statusCode).toBe(200);
      expect((await runtime.app.inject({ method: "GET", url: "/main.js" })).statusCode).toBe(401);
      expect((await runtime.app.inject({ method: "GET", url: "/api/v1/projects" })).statusCode).toBe(401);

      const localHeaders = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787" };
      expect((await runtime.app.inject({ method: "POST", url: "/api/v1/pairing/local-browser", headers: { ...localHeaders, origin: "https://other.example" } })).statusCode).toBe(403);
      expect((await runtime.app.inject({ method: "POST", url: "/api/v1/pairing/local-browser", headers: { ...localHeaders, "x-forwarded-for": "100.64.0.2" } })).statusCode).toBe(403);
      const paired = await runtime.app.inject({ method: "POST", url: "/api/v1/pairing/local-browser", headers: localHeaders });
      expect(paired.statusCode).toBe(201);
      const token = paired.json().data.token as string;
      const identity = await runtime.app.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
      expect(identity.json().data.user.id).toBe(administrator.id);
    } finally {
      await runtime.app.close();
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unexpected web UI test directory");
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redeems a one-use consumer invite through the restricted gateway with private history", async () => {
    const root = await mkdtemp(join(tmpdir(), "fitz-shared-web-ui-"));
    mkdirSync(join(root, "renderer"), { recursive: true });
    mkdirSync(join(root, "ui", "chat"), { recursive: true });
    writeFileSync(join(root, "renderer", "index.html"), "<!doctype html><title>Shared Fitz</title>");
    writeFileSync(join(root, "renderer", "web-bridge.js"), "window.bridgeLoaded = true;");
    writeFileSync(join(root, "renderer", "styles.css"), "@import '../ui/chat/composer.css';");
    writeFileSync(join(root, "ui", "chat", "composer.css"), ".composer { color: red; }");
    writeFileSync(join(root, "renderer.js"), "window.rendererLoaded = true;");
    writeFileSync(join(root, "main.js"), "private desktop code");
    const store = SqliteStore.memory();
    const security = new SecurityService(store, "shared-web-ui-test-pepper");
    const admin = security.createUser("Owner", "administrator");
    const friend = security.createUser("Friend", "consumer");
    const adminToken = security.issueDevice(admin.id, "Desktop").token;
    const hosting = {
      status: async () => ({ online: true, publicUrl: "https://fitz.example.test" }),
      configuration: () => ({ defaults: { route: "default", effort: "normal" } }),
    } as unknown as HostingService;
    const runtime = createHost({ store, security, authMode: "required", webUiRoot: root, hostingService: hosting });
    let gateway: SharedHostGateway | undefined;
    try {
      const hostOrigin = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
      gateway = new SharedHostGateway({ target: new URL(hostOrigin), port: 0, webUiEnabled: true });
      await gateway.start();
      const publicOrigin = gateway.origin;
      const page = await fetch(`${publicOrigin}/renderer/index.html`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Shared Fitz");
      for (const asset of ["/renderer/web-bridge.js", "/renderer/styles.css", "/ui/chat/composer.css", "/renderer.js"]) {
        expect((await fetch(`${publicOrigin}${asset}`)).status).toBe(200);
      }
      expect((await fetch(`${publicOrigin}/main.js`)).status).toBe(401);
      expect((await fetch(`${publicOrigin}/api/v1/management/users`)).status).toBe(401);

      const adminHeaders = { authorization: `Bearer ${adminToken}` };
      const inviteResponse = await runtime.app.inject({ method: "POST", url: `/api/v1/management/users/${friend.id}/web-invites`, headers: adminHeaders, payload: {} });
      expect(inviteResponse.statusCode).toBe(201);
      const inviteUrl = new URL(inviteResponse.json().data.url as string);
      expect(inviteUrl.origin).toBe("https://fitz.example.test");
      const code = new URLSearchParams(inviteUrl.hash.slice(1)).get("invite");
      expect(code).toBeTruthy();
      const claim = await fetch(`${publicOrigin}/api/v1/pairing/web-invite`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
      });
      expect(claim.status).toBe(201);
      const token = (await claim.json() as { data: { token: string } }).data.token;
      expect((await fetch(`${publicOrigin}/api/v1/pairing/web-invite`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }),
      })).status).toBe(403);
      expect((await fetch(`${publicOrigin}/api/v1/me`, { headers: { authorization: `Bearer ${token}` } }).then((response) => response.json()) as { data: { user: { id: string } } }).data.user.id).toBe(friend.id);
      expect((await fetch(`${publicOrigin}/api/v1/me`, { headers: adminHeaders })).status).toBe(403);
      expect((await fetch(`${publicOrigin}/api/v1/management/users`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
      const consumerHeaders = { authorization: `Bearer ${token}` };
      const configuration = await fetch(`${publicOrigin}/api/v1/configuration`, { headers: consumerHeaders });
      expect(configuration.status).toBe(200);
      expect((await configuration.json() as { isAdministrator: boolean }).isAdministrator).toBe(false);
      expect((await fetch(`${publicOrigin}/health`, { headers: consumerHeaders })).status).toBe(200);
      expect((await fetch(`${publicOrigin}/api/v1/intents`, { headers: consumerHeaders })).status).toBe(200);

      const adminChat = await runtime.app.inject({ method: "POST", url: "/api/v1/chats", headers: adminHeaders, payload: { title: "Private owner chat", routeId: "default" } });
      expect(adminChat.statusCode).toBe(201);
      const friendChats = await fetch(`${publicOrigin}/api/v1/chats`, { headers: consumerHeaders });
      expect((await friendChats.json() as { data: unknown[] }).data).toEqual([]);
      expect((await fetch(`${publicOrigin}/api/v1/sessions/${adminChat.json().data.id}`, { headers: consumerHeaders })).status).toBe(403);
      const friendChat = await fetch(`${publicOrigin}/api/v1/chats`, {
        method: "POST", headers: { ...consumerHeaders, "content-type": "application/json" },
        body: JSON.stringify({ title: "Friend chat", routeId: "default" }),
      });
      expect(friendChat.status).toBe(201);
      const friendSessionId = (await friendChat.json() as { data: { id: string } }).data.id;
      const upload = await fetch(`${publicOrigin}/api/v1/sessions/${friendSessionId}/artifacts/content`, {
        method: "POST",
        headers: {
          ...consumerHeaders,
          "content-type": "application/x-fitz-artifact",
          "x-fitz-artifact-name": encodeURIComponent("reference.png"),
          "x-fitz-artifact-mime": "image/png",
        },
        body: Buffer.from([1, 2, 3, 4]),
      });
      expect(upload.status).toBe(201);
      expect((await fetch(`${publicOrigin}/api/v1/chats`, { headers: consumerHeaders }).then((response) => response.json()) as { data: Array<{ id: string }> }).data.map((chat) => chat.id)).toEqual([friendSessionId]);
      security.updateUser(friend.id, { status: "disabled" });
      expect((await fetch(`${publicOrigin}/api/v1/chats`, { headers: consumerHeaders })).status).toBe(403);
    } finally {
      await gateway?.stop();
      await runtime.app.close();
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error("Unexpected shared web UI test directory");
      rmSync(root, { recursive: true, force: true });
    }
  });
});
