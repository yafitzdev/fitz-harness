import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isAllowedExternalUrl, requireInAppBrowserUrl, validateHostUrl, validateRequestPath } from "./security.js";

describe("desktop security boundary", () => {
  it("limits renderer bridge paths and external protocols", () => {
    expect(validateRequestPath("/api/v1/projects")).toBe("/api/v1/projects");
    expect(() => validateRequestPath("//attacker.test/")).toThrow();
    expect(() => validateRequestPath("/healthz")).toThrow();
    expect(() => validateRequestPath("/internal/secrets")).toThrow();
    expect(isAllowedExternalUrl("https://openai.com")).toBe(true);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
  });

  it("requires TLS and a clean origin for remote API connections", () => {
    expect(validateHostUrl("http://127.0.0.1:8787").origin).toBe("http://127.0.0.1:8787");
    expect(validateHostUrl("https://fitz.example.com").origin).toBe("https://fitz.example.com");
    expect(() => validateHostUrl("http://fitz.example.com")).toThrow("HTTPS");
    expect(() => validateHostUrl("https://user:secret@fitz.example.com")).toThrow("without credentials");
    expect(() => validateHostUrl("https://fitz.example.com/api")).toThrow("origin");
  });

  it("allows only credential-free HTTP URLs in the in-app browser", () => {
    expect(requireInAppBrowserUrl("http://127.0.0.1:3080")).toBe("http://127.0.0.1:3080/");
    expect(requireInAppBrowserUrl("https://example.com/path?q=1")).toBe("https://example.com/path?q=1");
    expect(() => requireInAppBrowserUrl("file:///etc/passwd")).toThrow();
    expect(() => requireInAppBrowserUrl("javascript:alert(1)")).toThrow();
    expect(() => requireInAppBrowserUrl("https://user:secret@example.com")).toThrow();
  });

  it("ships a restrictive renderer CSP and required interface regions", () => {
    const html = readFileSync(new URL("./renderer/index.html", import.meta.url), "utf8");
    const composer = readFileSync(new URL("./ui/chat/composer.ts", import.meta.url), "utf8");
    expect(html).toContain("connect-src 'self'");
    expect(html).toContain('id="projects"');
    expect(html).toContain('id="new-session"');
    expect(html).toContain('id="messages"');
    expect(composer).toContain('id="composer"');
    expect(html).not.toContain('id="pairing-page"');
    expect(html).toContain('id="request-queue"');
    expect(html).not.toContain("unsafe-eval");
    expect(readFileSync(new URL("./ui/inspector/inspector-panel.ts", import.meta.url), "utf8"))
      .toContain('id = "artifact-preview"');
  });
});
