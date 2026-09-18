import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createToolSearchTool,
  DEFAULT_PINNED_TOOLS,
  rankTools,
  selectInitialTools,
  TOOL_SEARCH_TOOL,
} from "./tool-search.js";

function tool(name: string, description: string, label = name): ToolDefinition {
  return {
    name,
    label,
    description,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  };
}

describe("tool search", () => {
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

  it("ranks exact names ahead of descriptive matches and tolerates plurals", () => {
    const tools = [
      tool("generate_video", "Create a short animated clip"),
      tool("generate_image", "Create images and illustrations"),
      tool("asset_catalog", "Search generated images"),
    ];
    expect(rankTools(tools, "generate image").map((candidate) => candidate.name)).toEqual(["generate_image"]);
    expect(rankTools(tools, "illustration")[0]?.name).toBe("generate_image");
  });

  it("activates matching hidden tools and reports already-active matches", async () => {
    const tools = [tool("read", "Read files"), tool("generate_image", "Create images and illustrations")];
    let active = ["read", TOOL_SEARCH_TOOL];
    const activate = vi.fn((names: readonly string[]) => { active = [...active, ...names]; });
    const search = createToolSearchTool({
      tools: () => tools,
      activeToolNames: () => active,
      activateToolNames: activate,
    });

    const first = await search.execute("call-1", { query: "images" });
    expect(activate).toHaveBeenCalledWith(["generate_image"]);
    expect(first.details).toEqual(expect.objectContaining({ activated: ["generate_image"] }));
    expect(first.content[0]).toEqual(expect.objectContaining({ text: expect.stringContaining("generate_image (activated)") }));

    const second = await search.execute("call-2", { query: "generate_image" });
    expect(activate).toHaveBeenCalledTimes(1);
    expect(second.content[0]).toEqual(expect.objectContaining({ text: expect.stringContaining("generate_image (already active)") }));
  });
});
