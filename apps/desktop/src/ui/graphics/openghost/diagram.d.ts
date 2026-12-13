export interface DrawingView {
  source: string | null;
  good: string;
  result: { kind: string } | null;
  update(source: string, live?: boolean): boolean;
  render(): void;
  destroy(): void;
}
export interface DrawingEngine {
  view(element: HTMLElement, onChange?: (() => void) | null, options?: { instant?: boolean }): DrawingView;
}
export function createDrawingEngine(dependencies: {
  I18n: { t(key: string, params?: Record<string, string | number>): string };
  FileKinds: unknown;
  Glyphs: unknown;
}): DrawingEngine;
