import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const TOOL_SEARCH_TOOL = "tool_search";
export const DEFAULT_TOOL_SEARCH_THRESHOLD = 20;

/** Tools that remain model-visible when the registry crosses the discovery
 * threshold. Pi's native surface and the user's non-negotiable web search stay
 * direct; planning/delegation controls cannot safely be hidden behind search. */
export const DEFAULT_PINNED_TOOLS = [
  "read", "bash", "edit", "write", "grep", "find", "ls",
  "web_search", "browser", "agent_plan", "subagent",
] as const;

export interface ToolSearchSelection {
  enabled: boolean;
  active: string[];
  hidden: string[];
}

export interface ToolSearchController {
  tools(): readonly ToolDefinition[];
  activeToolNames(): readonly string[];
  activateToolNames(names: readonly string[]): void;
}

const parameters = Type.Object({
  query: Type.String({
    minLength: 1,
    maxLength: 200,
    description: "Capability or tool name to find, such as calendar, generate image, or database query",
  }),
  limit: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: 5,
    description: "Maximum matching tools to activate; defaults to 3",
  })),
});

/** Decides whether discovery mode is needed and computes its deliberately small
 * initial surface. An explicit runtime allowlist bypasses this helper entirely. */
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

/** A runtime-owned discovery tool. Search is local and deterministic; matching
 * definitions are activated in Pi's existing registry for the very next model
 * turn, without creating a third execution layer or bypassing normal policy. */
export function createToolSearchTool(controller: ToolSearchController): ToolDefinition<typeof parameters> {
  return {
    name: TOOL_SEARCH_TOOL,
    label: "Find tools",
    description: "Find capabilities that are not currently visible and activate the best matching tools for subsequent calls in this run. Use this when the needed capability is absent from the current tool list.",
    promptSnippet: "Find and activate tools that are currently hidden",
    promptGuidelines: [
      "When the required capability is not in the visible tool list, call tool_search with a short capability phrase, then use the activated tool.",
      "Do not use tool_search for capabilities already provided by a visible tool.",
    ],
    parameters,
    execute: async (_toolCallId, input) => {
      const active = new Set(controller.activeToolNames());
      const candidates = controller.tools().filter((tool) => tool.name !== TOOL_SEARCH_TOOL);
      const matches = rankTools(candidates, input.query).slice(0, input.limit ?? 3);
      if (!matches.length) {
        const hidden = candidates.filter((tool) => !active.has(tool.name));
        const hint = hidden.length
          ? ` Hidden tools include: ${hidden.slice(0, 10).map((tool) => `${tool.name} (${singleLine(tool.description)})`).join("; ")}.`
          : " No tools are currently hidden.";
        return result(`No tools matched ${JSON.stringify(input.query)}.${hint}`, {
          query: input.query,
          activated: [],
          remainingHidden: hidden.length,
        });
      }

      const activated = matches.filter((tool) => !active.has(tool.name));
      if (activated.length) controller.activateToolNames(activated.map((tool) => tool.name));
      const lines = matches.map((tool) => {
        const status = active.has(tool.name) ? "already active" : "activated";
        return `- ${tool.name} (${status}): ${singleLine(tool.description)}`;
      });
      const activeAfter = new Set([...active, ...activated.map((tool) => tool.name)]);
      const remainingHidden = candidates.filter((tool) => !activeAfter.has(tool.name)).length;
      return result(`Tool matches for ${JSON.stringify(input.query)}:\n${lines.join("\n")}\nThe activated tools are available for the next call.`, {
        query: input.query,
        activated: activated.map((tool) => tool.name),
        matches: matches.map((tool) => tool.name),
        remainingHidden,
      });
    },
  };
}

export function rankTools(tools: readonly ToolDefinition[], query: string): ToolDefinition[] {
  const phrase = normalize(query);
  const queryTokens = tokens(query);
  if (!phrase || !queryTokens.length) return [];
  const exact = tools.find((tool) => normalize(tool.name.replaceAll("_", " ")) === phrase);
  if (exact) return [exact];
  return tools
    .map((tool, index) => ({ tool, index, score: scoreTool(tool, phrase, queryTokens) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.tool);
}

function scoreTool(tool: ToolDefinition, phrase: string, queryTokens: readonly string[]): number {
  const name = normalize(tool.name.replaceAll("_", " "));
  const label = normalize(tool.label);
  const description = normalize(tool.description);
  const snippet = normalize(tool.promptSnippet ?? "");
  const guidelines = normalize((tool.promptGuidelines ?? []).join(" "));
  const fields = [name, label, description, snippet, guidelines];
  let score = name === phrase ? 1_000 : name.startsWith(phrase) ? 500 : name.includes(phrase) ? 250 : 0;
  if (label === phrase) score += 400;
  else if (label.includes(phrase)) score += 160;
  if (description.includes(phrase)) score += 100;
  if (snippet.includes(phrase)) score += 80;
  for (const queryToken of queryTokens) {
    const weights = [80, 55, 24, 18, 8];
    for (let index = 0; index < fields.length; index += 1) {
      const fieldTokens = tokens(fields[index]!);
      if (fieldTokens.some((token) => token === queryToken || stem(token) === stem(queryToken))) score += weights[index]!;
      else if (fields[index]!.includes(queryToken)) score += Math.max(1, Math.floor(weights[index]! / 3));
    }
  }
  return score;
}

function tokens(value: string): string[] {
  return normalize(value).split(" ").filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

function stem(value: string): string {
  return value.length > 4 && value.endsWith("s") ? value.slice(0, -1) : value;
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function result(text: string, details: unknown) {
  return { content: [{ type: "text" as const, text }], details };
}

const STOP_WORDS = new Set(["a", "an", "and", "for", "of", "the", "to", "tool", "tools", "with"]);
