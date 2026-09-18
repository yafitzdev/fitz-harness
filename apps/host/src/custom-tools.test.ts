import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import type { ToolDefinition } from "@fitz/agent-pi";
import { listFitzToolSummaries } from "./custom-tools.js";

function tool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `${name} description`,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  };
}

describe("built-in tool inventory", () => {
  it("shows Fitz core discovery and web tools without duplicating Pi's bash", () => {
    const summaries = listFitzToolSummaries([tool("bash"), tool("agent_plan")]);
    const names = summaries.map((entry) => entry.name);
    expect(names).toEqual(expect.arrayContaining([
      "browser", "web_search", "source_check", "fetch_content", "get_search_content", "tool_search", "agent_plan",
    ]));
    expect(names).not.toContain("bash");
  });
});
