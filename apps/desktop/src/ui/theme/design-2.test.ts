import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const declarations = (css: string) => new Map([...css.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1]!, match[2]!.trim()]));
const original = declarations(source("./tokens.css"));
const overrides = declarations(source("./design-2.css"));
const light = new Map([...original, ...overrides]);
function resolve(token: string): string {
  const value = light.get(token)!;
  const alias = value.match(/^var\((--[\w-]+)\)$/);
  return alias ? resolve(alias[1]!) : value;
}
function luminance(hex: string): number {
  const rgb = [1, 3, 5].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
    .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
  return rgb[0]! * .2126 + rgb[1]! * .7152 + rgb[2]! * .0722;
}
function contrast(a: string, b: string): number {
  const values = [luminance(a), luminance(b)].sort((a, b) => b - a);
  return (values[0]! + .05) / (values[1]! + .05);
}

describe("Claude-inspired Design 2", () => {
  it("uses the reference's exact paper and prompt-bubble shades", () => {
    expect(resolve("--bg")).toBe("#f8f8f6");
    expect(resolve("--window-background")).toBe("#f8f8f6");
    expect(resolve("--browser-surface")).toBe("#f8f8f6");
    expect(resolve("--user-message-surface")).toBe("#eeeeec");
    expect(resolve("--text")).toBe("#242422");
    expect(resolve("--color-scheme")).toBe("light");
  });
  it("uses one serif family throughout the interface while retaining monospace code", () => {
    expect(resolve("--font-assistant")).toContain('"Anthropic Serif"');
    expect(resolve("--font-assistant")).toContain("Georgia");
    expect(resolve("--font-ui")).toBe(resolve("--font-assistant"));
    expect(resolve("--font-prompt-preview")).toBe(resolve("--font-ui"));
    expect(resolve("--font-technical-label")).toBe(resolve("--font-ui"));
    expect(resolve("--font-ui")).not.toContain("sans-serif");
    expect(resolve("--font-mono")).toContain("monospace");
    expect(resolve("--assistant-font-size")).toBe("15px");
    expect(resolve("--assistant-line-height")).toBe("26px");
    // Designs change family/colors, not the shared reading scale.
    for (const token of original.keys()) if (/font-size$|line-height$/.test(token))
      expect(overrides.has(token), `${token} must stay shared`).toBe(false);
    const shell = source("../../renderer/styles.css");
    expect(shell).toMatch(/\.message\.assistant \.message-body\s*\{[^}]*font-family: var\(--font-assistant\)/);
    expect(shell).toContain("background: var(--user-message-surface)");
    expect(overrides.has("--font-mono")).toBe(false);
  });
  it("keeps muted text, functional colors and action labels readable", () => {
    for (const role of ["--text", "--muted", "--subtle", "--link", "--status-danger", "--status-success", "--status-warning", "--syntax-comment", "--syntax-keyword", "--syntax-string", "--syntax-builtin", "--syntax-property"])
      for (const surface of ["--bg", "--user-message-surface"])
        expect(contrast(resolve(role), resolve(surface)), `${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(resolve("--accent-text"), resolve("--accent"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(resolve("--danger-action-text"), resolve("--status-danger-strong"))).toBeGreaterThanOrEqual(4.5);
    expect(resolve("--overlay-color")).toBe(resolve("--text"));
    expect(resolve("--shadow-color")).toBe("#000000");
    expect(resolve("--mask-opaque")).toBe("#000000");
    expect(source("./design-2.css")).not.toMatch(/url\(|@import|@font-face/);
  });
  it("leaves Original's palette and response typography intact", () => {
    expect(original.get("--grey-100")).toBe("#17181c");
    expect(original.get("--brand-blue")).toBe("#6bb2ff");
    expect(original.get("--font-assistant")).toBe("var(--font-ui)");
    expect(original.get("--assistant-font-size")).toBe("var(--chat-font-size)");
    expect(original.get("--user-message-surface")).toBe("var(--tint-2)");
    expect(original.get("--font-ui")).toContain("sans-serif");
    expect(original.get("--font-prompt-preview")).toBe('Consolas, "Cascadia Mono", monospace');
    expect(original.get("--font-technical-label")).toBe('"Cascadia Mono", Consolas, monospace');
  });
});
