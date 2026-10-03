import { readFileSync } from "node:fs";

/** Resolve a hex color from the renderer's CSS token register for native chrome. */
export function readThemeColor(path: string, token: string): string {
  return resolveBaseThemeColor(readFileSync(path, "utf8"), token);
}

/** Native startup uses the base palette only, never a later conditional rule.
 * The renderer publishes its actual computed palette once CSS has loaded. */
export function resolveBaseThemeColor(css: string, token: string): string {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations = new Map<string, string>();
  let depth = 0;
  let headerStart = 0;
  let rootStart: number | undefined;
  for (let index = 0; index < source.length; index++) {
    if (source[index] === "{") {
      if (depth === 0 && source.slice(headerStart, index).trim() === ":root") rootStart = index + 1;
      depth++;
    } else if (source[index] === "}") {
      if (depth === 1 && rootStart !== undefined) {
        for (const match of source.slice(rootStart, index).matchAll(/(--[a-zA-Z0-9-]+)\s*:\s*([^;]+);/g)) {
          declarations.set(match[1]!, match[2]!.trim());
        }
        rootStart = undefined;
      }
      depth--;
      headerStart = index + 1;
    }
  }

  const resolve = (name: string, seen = new Set<string>()): string => {
    if (seen.has(name)) throw new Error(`Circular theme token: ${name}`);
    const value = declarations.get(name);
    if (!value) throw new Error(`Missing theme token: ${name}`);
    const reference = value.match(/^var\((--[a-zA-Z0-9-]+)\)$/)?.[1];
    if (reference) return resolve(reference, new Set([...seen, name]));
    if (!/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`Theme token ${name} must resolve to a six-digit hex color`);
    return value;
  };

  return resolve(token);
}
