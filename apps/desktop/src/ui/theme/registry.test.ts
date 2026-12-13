import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DESIGNS } from "./designs.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const register = join(root, "ui/theme/tokens.css");
const palettes = new Set(DESIGNS.map(design => join(root, "ui/theme", design.stylesheet)));
// OpenGhost's licensed drawing skin retains its upstream palette for personal use.
// First-party components continue to use the Fitz color registry.
palettes.add(join(root, "ui/graphics/openghost/drawings.css"));
palettes.add(join(root, "ui/graphics/chat-drawings.css"));
const clean = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "");
function files(path: string): string[] { return readdirSync(path, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(path, entry.name)) : [join(path, entry.name)]); }

describe("color registry ownership", () => {
  it("keeps literal colors and forced color schemes out of component styles", () => {
    const violations: string[] = [];
    for (const path of files(root).filter(path => path.endsWith(".css") && !palettes.has(path))) {
      const source = clean(readFileSync(path, "utf8"));
      for (const match of source.matchAll(/(?:^|[;{])\s*([\w-]+)\s*:\s*([^;}]+)/g)) {
        const value = match[2]!.replace(/var\([^)]*\)/g, "");
        if (/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/i.test(value)
          || /^(?:color|background.*|border.*|outline.*|fill|stroke)$/.test(match[1]!) && /\b(?:white|black|red|blue|green|orange|purple|gray|grey|silver|pink|yellow|navy|ivory|whitesmoke)\b/i.test(value)
          || match[1] === "color-scheme" && /\b(?:dark|light)\b/.test(value)) violations.push(`${path}: ${match[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });
  it.each(DESIGNS)("defines every $label registry alias without cycles or dangling references", design => {
    const sources = readFileSync(register, "utf8") + (design.stylesheet === "tokens.css" ? "" : readFileSync(join(root, "ui/theme", design.stylesheet), "utf8"));
    const values = new Map([...clean(sources).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(match => [match[1]!, match[2]!]));
    const visit = (token: string, chain: string[] = []) => {
      expect(chain, `Circular registry alias ${[...chain, token].join(" → ")}`).not.toContain(token);
      expect(values.has(token), `Missing registry token ${token}`).toBe(true);
      for (const match of values.get(token)!.matchAll(/var\(\s*(--[\w-]+)/g)) visit(match[1]!, [...chain, token]);
    };
    values.forEach((_value, token) => visit(token));
  });
  it("ships every imported component stylesheet", () => {
    const shell = join(root, "renderer/styles.css");
    for (const match of readFileSync(shell, "utf8").matchAll(/@import\s+"([^"]+)"/g)) expect(readFileSync(join(dirname(shell), match[1]!), "utf8").length).toBeGreaterThan(0);
  });
  it("loads every registered design stylesheet with the shell", () => {
    const shell = readFileSync(join(root, "renderer/styles.css"), "utf8");
    for (const design of DESIGNS) {
      expect(shell).toContain(`@import "../ui/theme/${design.stylesheet}"`);
      expect(readFileSync(join(root, "ui/theme", design.stylesheet), "utf8")).toBeTruthy();
    }
  });
  it("scopes Design 2 overrides to existing shared roles", () => {
    const base = clean(readFileSync(register, "utf8"));
    const second = clean(readFileSync(join(root, "ui/theme/design-2.css"), "utf8"));
    expect(second).toMatch(/^\s*:root\[data-design="design-2"\]\s*\{/);
    expect(second.match(/\{/g)).toHaveLength(1);
    expect(second.match(/\}/g)).toHaveLength(1);
    const defined = new Set([...base.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]));
    for (const match of second.matchAll(/(--[\w-]+)\s*:/g)) expect(defined.has(match[1])).toBe(true);
  });
  it("restores the saved design before the first stylesheet and renderer initialization", () => {
    const html = readFileSync(join(root, "renderer/index.html"), "utf8");
    expect(html.indexOf('src="../ui/theme/design-bootstrap.js"')).toBeGreaterThan(-1);
    expect(html.indexOf('src="../ui/theme/design-bootstrap.js"')).toBeLessThan(html.indexOf('rel="stylesheet"'));
    const renderer = readFileSync(join(root, "renderer.ts"), "utf8");
    expect(renderer.indexOf("const unbindDesignSelector")).toBeLessThan(renderer.indexOf("const unbindThemeSurfaces"));
  });
});
