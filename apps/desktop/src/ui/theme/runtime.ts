import type { NativeThemeColors } from "../../theme-contract.js";

/** CSS computes aliases/mixes; consumers never maintain a second palette. */
export function themeValue(token: string, root = document.documentElement): string {
  const value = getComputedStyle(root).getPropertyValue(token).trim();
  if (!value) throw new Error(`Missing computed theme token: ${token}`);
  return value;
}

export function themeColorScheme(root = document.documentElement): "dark" | "light" {
  const value = themeValue("--color-scheme", root);
  if (value !== "dark" && value !== "light") throw new Error("Theme color scheme must be dark or light");
  return value;
}

/** Mermaid and Electron need hex, including for computed color-mix results.
 * Only opaque sRGB colors are accepted; tints aren't native/diagram surfaces. */
export function opaqueThemeHex(value: string): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  const rgb = value.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(1(?:\.0+)?))?\s*\)$/i);
  const srgb = value.match(/^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*1(?:\.0+)?)?\)$/i);
  const channels = rgb ? rgb.slice(1, 4).map(Number) : srgb ? srgb.slice(1, 4).map(part => Number(part) * 255) : undefined;
  if (!channels || channels.some(part => !Number.isFinite(part) || part < 0 || part > 255)) throw new Error(`Expected opaque sRGB theme color: ${value}`);
  return `#${channels.map(part => Math.round(part).toString(16).padStart(2, "0")).join("")}`;
}

export function themeHex(token: string): string {
  const value = themeValue(token);
  try { return opaqueThemeHex(value); }
  catch {
    // Custom properties substitute var() but defer color-mix evaluation until
    // used in a real color property. Let Chromium evaluate it, not a JS palette.
    const probe = document.createElement("span");
    probe.hidden = true;
    probe.style.color = `var(${token})`;
    document.documentElement.append(probe);
    try { return opaqueThemeHex(getComputedStyle(probe).color); }
    finally { probe.remove(); }
  }
}

export function nativeThemeColors(): NativeThemeColors {
  return { windowBackground: themeHex("--window-background"), browserBackground: themeHex("--browser-surface") };
}

/** Follows design selection, registry overrides and CSS reloads.
 * Return cleanup so future window/test lifecycles don't retain observers. */
export function bindThemeSurfaces(publish: (colors: NativeThemeColors) => void, onChange: () => void): () => void {
  let signature = "";
  const update = () => {
    const next = JSON.stringify([nativeThemeColors(), themeColorScheme(),
      ...["--diagram-surface", "--diagram-node", "--diagram-text", "--diagram-border", "--diagram-line", "--font-ui", "--scrollbar-thumb", "--scrollbar-thumb-hover"].map(token => themeValue(token))]);
    if (next === signature) return;
    signature = next;
    publish(nativeThemeColors());
    onChange();
  };
  update();
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributes: true });
  const loaded = (event: Event) => { if (event.target instanceof HTMLLinkElement || event.target instanceof HTMLStyleElement) update(); };
  document.addEventListener("load", loaded, true);
  return () => { observer.disconnect(); document.removeEventListener("load", loaded, true); };
}
