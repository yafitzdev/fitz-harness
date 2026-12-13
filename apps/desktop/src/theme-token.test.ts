import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readThemeColor, resolveBaseThemeColor } from "./theme-token.js";
import { parseNativeThemeColors } from "./theme-contract.js";

describe("theme token bridge", () => {
  it("resolves native window chrome from the CSS color register", () => {
    const tokens = fileURLToPath(new URL("./ui/theme/tokens.css", import.meta.url));
    expect(readThemeColor(tokens, "--window-background")).toBe("#17181c");
    expect(readThemeColor(tokens, "--browser-surface")).toBe("#17181c");
  });
  it("ignores comments, conditional designs and media rules at native startup", () => {
    const css = `/* --window-background: #ffffff; */
      :root { --base: #123456; --window-background: var(--base); }
      :root[data-design=light] { --base: #ffffff; }
      @media (prefers-color-scheme: light) { :root { --base: #eeeeee; } }
      .widget { --base: #999999; }`;
    expect(resolveBaseThemeColor(css, "--window-background")).toBe("#123456");
  });
  it("rejects missing, circular and non-hex startup colors", () => {
    expect(() => resolveBaseThemeColor(":root {}", "--missing")).toThrow("Missing");
    expect(() => resolveBaseThemeColor(":root { --a: var(--b); --b: var(--a); }", "--a")).toThrow("Circular");
    expect(() => resolveBaseThemeColor(":root { --a: red; }", "--a")).toThrow("six-digit");
  });
  it("accepts only the narrow opaque native-color bridge contract", () => {
    expect(parseNativeThemeColors({ windowBackground: "#123456", browserBackground: "#abcdef" })).toEqual({ windowBackground: "#123456", browserBackground: "#abcdef" });
    for (const bad of [null, {}, { windowBackground: "red", browserBackground: "#abcdef" }, { windowBackground: "#123456", browserBackground: "rgba(0,0,0,.5)" }]) expect(parseNativeThemeColors(bad)).toBeUndefined();
  });
});
