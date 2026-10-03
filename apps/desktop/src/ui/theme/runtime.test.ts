// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindThemeSurfaces, nativeThemeColors, opaqueThemeHex, themeColorScheme, themeHex } from "./runtime.js";
import { diagramThemeConfig } from "./diagram-theme.js";
import { previewScrollbarCss } from "../inspector/resource-inspector.js";

const palette = {
  "--color-scheme": "dark", "--font-ui": "sans-serif",
  "--window-background": "#123456", "--browser-surface": "#234567",
  "--diagram-surface": "#345678", "--diagram-node": "#456789", "--diagram-text": "#fefefe",
  "--diagram-border": "#56789a", "--diagram-line": "#6789ab",
  "--scrollbar-thumb": "#789abc", "--scrollbar-thumb-hover": "#89abcd",
};
beforeEach(() => { for (const [token, value] of Object.entries(palette)) document.documentElement.style.setProperty(token, value); });
afterEach(() => { document.documentElement.removeAttribute("style"); vi.restoreAllMocks(); });

describe("registry-backed theme surfaces", () => {
  it("converts opaque browser color representations without a duplicate palette", () => {
    expect(opaqueThemeHex("rgb(32, 33, 37)")).toBe("#202125");
    expect(opaqueThemeHex("color(srgb 0.12549 0.12941 0.1451)")).toBe("#202125");
    for (const value of ["red", "rgba(0,0,0,.5)", "color(srgb 0 0 0 / .5)", "rgb(999, 0, 0)"]) expect(() => opaqueThemeHex(value)).toThrow();
  });
  it("uses a real CSS color property to resolve deferred mix expressions", () => {
    document.documentElement.style.setProperty("--diagram-node", "color-mix(in srgb, var(--diagram-surface), white 4%)");
    const computed = getComputedStyle;
    vi.spyOn(globalThis, "getComputedStyle").mockImplementation(element => element.tagName === "SPAN"
      ? { color: "color(srgb 0.12549 0.12941 0.1451)" } as CSSStyleDeclaration : computed(element));
    expect(themeHex("--diagram-node")).toBe("#202125");
    expect(document.documentElement.querySelector("span[hidden]")).toBeNull();
  });
  it("maps native, diagram and preview colors from the same register", () => {
    expect(nativeThemeColors()).toEqual({ windowBackground: "#123456", browserBackground: "#234567" });
    const config = diagramThemeConfig();
    expect(config.theme).toBe("base");
    expect(config.themeVariables).toMatchObject({ background: "#345678", primaryColor: "#456789", primaryTextColor: "#fefefe", lineColor: "#6789ab", darkMode: true });
    expect(config.secure).toEqual(expect.arrayContaining(["theme", "themeVariables"]));
    document.documentElement.style.setProperty("--color-scheme", "light");
    expect(themeColorScheme()).toBe("light");
    expect(diagramThemeConfig().themeVariables.darkMode).toBe(false);
    expect(previewScrollbarCss()).toContain("color-scheme:light!important");
    expect(previewScrollbarCss()).toContain("#789abc");
  });
  it("publishes before readiness, follows root overrides and stops on cleanup", async () => {
    const publish = vi.fn(); const changed = vi.fn();
    const cleanup = bindThemeSurfaces(publish, changed);
    try {
      expect(publish).toHaveBeenCalledTimes(1);
      document.documentElement.style.setProperty("--window-background", "#ffffff");
      await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
      expect(publish).toHaveBeenLastCalledWith({ windowBackground: "#ffffff", browserBackground: "#234567" });
      document.documentElement.setAttribute("data-unrelated", "test");
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(publish).toHaveBeenCalledTimes(2);
      cleanup();
      document.documentElement.style.setProperty("--window-background", "#eeeeee");
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(publish).toHaveBeenCalledTimes(2);
    } finally { cleanup(); document.documentElement.removeAttribute("data-unrelated"); }
  });
});
