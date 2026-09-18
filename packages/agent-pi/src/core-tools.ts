import { createRequire } from "node:module";
import { dirname } from "node:path";

export const BUNDLED_WEB_ACCESS_PACKAGE = "pi-web-access";

export interface CoreToolSummary {
  name: string;
  label: string;
  description: string;
}

/** Fitz-owned tools that are shipped with the runtime rather than installed or
 * managed as user extensions. The web suite is implemented by a pinned package
 * but loaded from the application dependency graph as part of agent-pi. */
export const FITZ_CORE_TOOL_SUMMARIES: readonly CoreToolSummary[] = [
  {
    name: "browser",
    label: "Browser",
    description: "Inspect the page currently open in Fitz on demand, as readable page text or a screenshot.",
  },
  {
    name: "web_search",
    label: "Web search",
    description: "Search the public web using Fitz's bundled research providers.",
  },
  {
    name: "source_check",
    label: "Source check",
    description: "Check a claim against current web sources and produce a research artifact.",
  },
  {
    name: "fetch_content",
    label: "Fetch content",
    description: "Fetch URLs and extract bounded readable content.",
  },
  {
    name: "get_search_content",
    label: "Get search content",
    description: "Read bounded slices from stored web-search and fetch results.",
  },
  {
    name: "tool_search",
    label: "Tool search",
    description: "Automatically appears above 20 registered tools and activates matching hidden tools in the current Pi session.",
  },
];

/** Absolute package directory used as a built-in Pi extension factory source. */
export function bundledWebAccessExtensionDir(): string {
  const require = createRequire(import.meta.url);
  return dirname(require.resolve(`${BUNDLED_WEB_ACCESS_PACKAGE}/package.json`));
}

/** Matches registry/catalog source strings as well as normalized package names. */
export function isBundledCorePiPackage(value: string): boolean {
  const normalized = value.startsWith("npm:") ? value.slice("npm:".length) : value;
  return normalized === BUNDLED_WEB_ACCESS_PACKAGE || normalized.startsWith(`${BUNDLED_WEB_ACCESS_PACKAGE}@`);
}
