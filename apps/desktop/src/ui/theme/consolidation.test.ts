import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Reference RGB inputs immediately before the 8% consolidation. Alpha is a
// separate dimension: grouping hues must not change surface/text opacity.
const reference: Record<string, string> = {
  "--brand-black": "#0d0d0d", "--brand-white": "#ffffff", "--brand-blue": "#6bb2ff",
  "--brand-neutral-light": "#aeb2b8", "--grey-950": "#f2f3ef", "--grey-900": "#e8e9e5",
  "--grey-850": "#d8dad5", "--grey-800": "#c8cbc5", "--grey-750": "#b9bcb6",
  "--grey-700": "#a9ada7", "--grey-650": "#9a9d98", "--grey-600": "#8d918b",
  "--grey-550": "#7d807b", "--grey-500": "#6b6e69", "--grey-450": "#5a5e58",
  "--grey-400": "#4a4d49", "--grey-100": "#17181c", "--grey-0": "#000000",
  "--tint-accent": "rgba(211,214,207,.45)", "--browser-surface": "#151515",
  "--sidebar": "#121316", "--floating-surface": "rgba(33,33,33,.96)",
  "--status-danger": "#ff6b63", "--status-danger-soft": "#e3a4a1", "--status-danger-strong": "#c42b1c",
  "--status-danger-tint": "rgba(232,124,120,.06)", "--status-success": "#65c98a", "--status-warning": "#e99a61",
  "--syntax-comment": "#7f848e", "--syntax-keyword": "#c678dd", "--syntax-title": "#61afef",
  "--syntax-string": "#98c379", "--syntax-number": "#d19a66", "--syntax-tag": "#e06c75",
  "--syntax-builtin": "#56b6c2", "--syntax-property": "#e5c07b", "--backdrop-strong": "rgba(24,24,24,.88)",
};
type Color = { rgb: number[]; alpha: number };
function literal(value: string): Color {
  if (/^#[0-9a-f]{6}$/i.test(value)) return { rgb: [1, 3, 5].map(index => Number.parseInt(value.slice(index, index + 2), 16)), alpha: 1 };
  const rgba = value.match(/^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/);
  if (!rgba) throw new Error(`Unsupported reference color: ${value}`);
  return { rgb: rgba.slice(1, 4).map(Number), alpha: Number(rgba[4]) };
}
const distance = (a: Color, b: Color) => Math.hypot(...a.rgb.map((value, index) => value - b.rgb[index]!)) / (255 * Math.sqrt(3)) * 100;

describe("8% default-palette consolidation budget", () => {
  const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const values = new Map([...css.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1]!, match[2]!.trim()]));
  function resolve(token: string): Color {
    const value = values.get(token)!;
    const alias = value.match(/^var\((--[\w-]+)\)$/);
    if (alias) return resolve(alias[1]!);
    const tint = value.match(/^color-mix\(in srgb, var\((--[\w-]+)\) ([\d.]+)%, transparent\)$/);
    if (tint) return { rgb: resolve(tint[1]!).rgb, alpha: resolve(tint[1]!).alpha * Number(tint[2]) / 100 };
    return literal(value);
  }
  it("moves every consolidated RGB input at most 8%, preserving its opacity", () => {
    for (const [token, original] of Object.entries(reference)) {
      const before = literal(original); const after = resolve(token);
      expect(distance(before, after), `${token} exceeds the RGB budget`).toBeLessThanOrEqual(8);
      expect(after.alpha, `${token} changed opacity`).toBeCloseTo(before.alpha, 8);
    }
  });
  it("requires every original pair in a shared cluster to be within 8%", () => {
    const clusters = new Map<string, string[]>();
    for (const token of Object.keys(reference)) {
      const key = resolve(token).rgb.join(",");
      clusters.set(key, [...(clusters.get(key) ?? []), token]);
    }
    expect(clusters.size).toBe(21);
    for (const tokens of clusters.values()) for (const a of tokens) for (const b of tokens)
      expect(distance(literal(reference[a]!), literal(reference[b]!)), `${a} / ${b} formed an over-wide cluster`).toBeLessThanOrEqual(8);
  });
  it("retains exact black/white utility endpoints and only 21 literal inputs", () => {
    expect(resolve("--grey-0").rgb).toEqual([0, 0, 0]);
    expect(resolve("--brand-white").rgb).toEqual([255, 255, 255]);
    expect([...css.matchAll(/#[0-9a-f]{6}\b|rgba?\([^)]*\)/gi)]).toHaveLength(21);
  });
});
