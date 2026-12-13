import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export const TOOL_SEARCH_TOOL = "tool_search";
export const DEFAULT_TOOL_SEARCH_THRESHOLD = 20;

/** Fitz owns the initial tool selection; Pi owns discovery and activation. */
export const DEFAULT_PINNED_TOOLS = [
  "read", "bash", "edit", "write", "grep", "find", "ls",
  "web_search", "browser", "agent_plan", "subagent",
] as const;

export interface ToolSearchSelection {
  enabled: boolean;
  active: string[];
  hidden: string[];
}

/** Explicit per-run allowlists bypass this threshold policy. */
export function selectInitialTools(
  toolNames: readonly string[],
  threshold = DEFAULT_TOOL_SEARCH_THRESHOLD,
  pinnedTools: readonly string[] = DEFAULT_PINNED_TOOLS,
): ToolSearchSelection {
  const unique = [...new Set(toolNames.filter((name) => name !== TOOL_SEARCH_TOOL))];
  const normalizedThreshold = Number.isFinite(threshold) ? Math.max(1, Math.floor(threshold)) : DEFAULT_TOOL_SEARCH_THRESHOLD;
  if (unique.length <= normalizedThreshold) return { enabled: false, active: unique, hidden: [] };

  const pinned = new Set(pinnedTools);
  const active = unique.filter((name) => pinned.has(name));
  const activeSet = new Set(active);
  return {
    enabled: true,
    active: [...active, TOOL_SEARCH_TOOL],
    hidden: unique.filter((name) => !activeSet.has(name)),
  };
}

/** Inactive direct tools are not searchable by Pi. Defer optional direct tools
 * without broadening extension-authored hidden or model-only restrictions. */
export function deferToolDefinitions(tools: readonly ToolDefinition[], hiddenNames: readonly string[]): ToolDefinition[] {
  const hidden = new Set(hiddenNames);
  return tools.map((tool) => ({
    ...tool,
    ...(hidden.has(tool.name) && (tool.exposure ?? "direct") === "direct" ? { exposure: "deferred" as const } : {}),
  }));
}
