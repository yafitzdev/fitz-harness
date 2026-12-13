import { createDrawingEngine, type DrawingEngine, type DrawingView } from "./openghost/diagram.js";
import { FileKinds } from "./openghost/file-kinds.js";
import { Glyphs } from "./openghost/glyphs.js";
import { I18n } from "./openghost/i18n.js";

let engine: DrawingEngine | undefined;
const views = new WeakMap<HTMLElement, DrawingView>();
let removalObserver: MutationObserver | undefined;

function observeRemovals(): void {
  if (removalObserver || !document.body) return;
  removalObserver = new MutationObserver(records => {
    for (const record of records) for (const node of record.removedNodes) {
      if (!(node instanceof HTMLElement) || node.isConnected) continue;
      if (views.has(node)) disposeDrawing(node);
      node.querySelectorAll<HTMLElement>(".chat-openghost").forEach(disposeDrawing);
    }
  });
  removalObserver.observe(document.body, { childList: true, subtree: true });
}

/** Model text is drawing data; the bundled renderer supplies all executable code. */
export function updateDrawing(element: HTMLElement, source: string, live: boolean): boolean {
  element.classList.add("chat-openghost", "md-diagram");
  element.dataset.drawingTheme = getComputedStyle(document.documentElement).getPropertyValue("--color-scheme").trim() || "dark";
  let view = views.get(element);
  if (!view) {
    if (!engine && !document.createElement("canvas").getContext("2d")) return false;
    engine ??= createDrawingEngine({ I18n, FileKinds, Glyphs });
    view = engine.view(element);
    views.set(element, view);
    observeRemovals();
  }
  return view.update(source, live);
}

export function disposeDrawing(element: HTMLElement): void {
  views.get(element)?.destroy();
  views.delete(element);
}

export function refreshDrawingTheme(element: HTMLElement): void {
  element.dataset.drawingTheme = getComputedStyle(document.documentElement).getPropertyValue("--color-scheme").trim() || "dark";
  views.get(element)?.render();
}
