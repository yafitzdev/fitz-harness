// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendMarkdown, configureChatContentRuntime, setMarkdown } from "../../markdown.js";
import { disposeDrawing, updateDrawing } from "./drawings.js";

beforeEach(() => {
  document.body.replaceChildren();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ measureText: (text: string) => ({ width: text.length * 7 }), font: "" } as unknown as CanvasRenderingContext2D);
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
  configureChatContentRuntime({ openReference: vi.fn() });
});
afterEach(() => document.querySelectorAll<HTMLElement>(".chat-diagram").forEach(disposeDrawing));

function message(source: string): HTMLElement {
  const target = document.createElement("div");
  document.body.append(target);
  setMarkdown(target, source);
  return target;
}

describe("OpenGhost drawings in Fitz chat", () => {
  it.each([
    "metrics\nTokens | 2400 | +12% good | 1000, 1800, 2400",
    "nutrition\nCalories | 1850 kcal | of 2200\nProtein | 132 g | of 150",
    "flowchart LR\nA[Start] --> B[Finish]",
    'xychart-beta\nx-axis [1, 2, 3]\nline "Train" [3, 2, 1]',
    'pie\n"A" : 3\n"B" : 2',
    "recipe\nabout 25 min | 2 servings\nIngredients\n Pasta | 200 g\nSteps\n Boil | 10 min",
    "route\nBerlin | Day 1 | Museum\n train | 2 h\nHamburg | Day 2 | Harbour",
    "wireframe\ntitle Demo\nhero Welcome\n text Hello\n button Start",
    "files\ntitle Output\nreport.pdf | 2 MB | 2026-10-03",
    "checklist\n[x] Tests | Passed\n[?] GPU | Unknown",
  ])("renders a native SVG with its inline editor: %s", source => {
    const target = message("```mermaid\n" + source + "\n```");
    expect(target.querySelector(".chat-openghost .dg-svg")).not.toBeNull();
    expect(target.querySelector('[data-action="edit"]')).not.toBeNull();
    expect(target.querySelector(".chat-content-failure")).toBeNull();
  });

  it("updates a drawing in place while its fence is still streaming", () => {
    const target = message("```mermaid\nmetrics\nCount | 2");
    const drawing = target.firstElementChild;
    const svg = drawing?.querySelector("svg.dg-svg");
    appendMarkdown(target, "\nSize | 4\n```\n\nDone");
    expect(target.firstElementChild).toBe(drawing);
    expect(drawing?.querySelector("svg.dg-svg")).toBe(svg);
    expect(target.textContent).toContain("Size");
  });

  it("does not report an old drawing as the result of unsupported new syntax", () => {
    const target = message("```mermaid\nmetrics\nCount | 2\n```");
    const figure = target.querySelector<HTMLElement>(".chat-diagram")!;
    expect(updateDrawing(figure, "unsupportedDiagram\nCount | 3", false)).toBe(false);
  });

  it("releases drawing observers when a chat is removed", async () => {
    const disconnect = vi.spyOn(ResizeObserver.prototype, "disconnect");
    const target = message("```mermaid\nmetrics\nCount | 2\n```");
    target.remove();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalled());
  });

  it("opens the editor and saves edited source through the chat runtime", async () => {
    const source = "```mermaid\nmetrics\nCount | 2\n```";
    const updated = "```mermaid\nmetrics\nCount | 3\n```";
    const saveDiagram = vi.fn(async () => ({ text: updated }));
    configureChatContentRuntime({ openReference: vi.fn(), saveDiagram });
    const target = message(source);
    target.querySelector<HTMLButtonElement>('[data-action="edit"]')!.click();
    expect(target.querySelector(".dg-editor")?.hasAttribute("hidden")).toBe(false);
    target.querySelector(".chat-diagram")!.dispatchEvent(new CustomEvent("diagram-edit", { detail: { from: "metrics\nCount | 2", to: "metrics\nCount | 3" } }));
    await vi.waitFor(() => expect(saveDiagram).toHaveBeenCalledOnce());
    expect(saveDiagram.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ blockId: "diagram:0", from: "metrics\nCount | 2", to: "metrics\nCount | 3" }));
  });

  it("renders diagram pictures and treats drawing labels as text", () => {
    const target = message('![Diagram](https://example.com/diagram.png)\n\n```mermaid\nmetrics\n<img src=x onerror=alert(1)> | 2\n```');
    expect(target.querySelector<HTMLImageElement>(".chat-image img")?.src).toBe("https://example.com/diagram.png");
    expect(target.querySelector(".chat-openghost img, .chat-openghost script")).toBeNull();
  });
});

describe("Drawing stylesheet isolation", () => {
  // Drawings size their SVG (and nested file/folder icons) from width/height
  // attributes. The app's 16px icon rule must not reach them: CSS sizes beat
  // presentation attributes and collapsed every drawing to a 16px square.
  it("keeps the global icon size off drawing SVG", () => {
    const css = readFileSync(resolve(process.cwd(), "apps/desktop/src/renderer/styles.css"), "utf8");
    expect(css).not.toMatch(/^svg\s*\{/m);
    expect(css).toMatch(/^svg:not\(:where\(\.chat-openghost svg\)\) \{ width: 16px; height: 16px;/m);
  });
});
