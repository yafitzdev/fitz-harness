import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PINNED_TOOLS, deferToolDefinitions, selectInitialTools, TOOL_SEARCH_TOOL } from "./tool-search.js";

function tool(name: string, exposure?: ToolDefinition["exposure"]): ToolDefinition {
  return {
    name, label: name, description: name, parameters: Type.Object({}),
    ...(exposure ? { exposure } : {}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  };
}

describe("Fitz tool discovery policy", () => {
  it("does not add discovery at or below the registry threshold", () => {
    const names = Array.from({ length: 20 }, (_, index) => `tool_${index}`);
    expect(selectInitialTools(names, 20)).toEqual({ enabled: false, active: names, hidden: [] });
  });

  it("keeps only pinned controls plus tool_search visible above the threshold", () => {
    const names = [...DEFAULT_PINNED_TOOLS, ...Array.from({ length: 15 }, (_, index) => `extra_${index}`)];
    const selected = selectInitialTools(names, 20);
    expect(selected.enabled).toBe(true);
    expect(selected.active).toEqual([...DEFAULT_PINNED_TOOLS, TOOL_SEARCH_TOOL]);
    expect(selected.hidden).toEqual(Array.from({ length: 15 }, (_, index) => `extra_${index}`));
  });

  it("makes optional direct tools searchable without changing shared definitions or restricted exposures", () => {
    const definitions = [tool("read"), tool("optional"), tool("direct", "direct"), tool("hidden", "hidden"), tool("ask", "model-only"), tool("script", "codemode")];
    const prepared = deferToolDefinitions(definitions, ["optional", "direct", "hidden", "ask", "script"]);
    expect(prepared.map((definition) => definition.exposure)).toEqual([undefined, "deferred", "deferred", "hidden", "model-only", "codemode"]);
    expect(definitions[1]?.exposure).toBeUndefined();
    expect(definitions[2]?.exposure).toBe("direct");
  });
});
