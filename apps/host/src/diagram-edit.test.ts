import { describe, expect, it } from "vitest";
import { editDiagramText } from "./diagram-edit.js";
import { parseChatContent } from "@fitz/protocol";

describe("Inline diagram edits", () => {
  const source = "\nIntro\n\n```mermaid\nmetrics\nCount | 2\n```\n\nAfter\n\n```mermaid\nmetrics\nCount | 2\n```\n";
  const diagrams = parseChatContent(source).blocks.filter(block => block.type === "diagram");

  it("changes only the selected diagram, preserving surrounding text and the other drawing", () => {
    const text = editDiagramText(source, diagrams[1]!.id, "metrics\nCount | 2", "metrics\nCount | 3");
    expect(text).toBe(source.replace(/Count \| 2(?=\n```\n$)/, "Count | 3"));
    expect(parseChatContent(text).blocks.filter(block => block.type === "diagram")).toHaveLength(2);
  });

  it("rejects stale edits and attempts to escape the diagram fence", () => {
    expect(() => editDiagramText(source, diagrams[0]!.id, "metrics\nCount | 1", "metrics\nCount | 3")).toThrow("changed");
    expect(() => editDiagramText(source, diagrams[0]!.id, "metrics\nCount | 2", "metrics\n```\nInjected prose")).toThrow("Invalid");
    expect(() => editDiagramText(source, "markdown:0", "Intro", "Other prose")).toThrow("not found");
  });

  it("accepts displayed LF source while preserving a Windows transcript's line endings", () => {
    const windowsText = "``` mermaid\r\nmetrics\r\nCount | 2\r\n```\r\n";
    const edited = editDiagramText(windowsText, "diagram:0", "metrics\nCount | 2", "metrics\nCount | 3");
    expect(edited).toBe(windowsText.replace("Count | 2", "Count | 3"));
  });
});
