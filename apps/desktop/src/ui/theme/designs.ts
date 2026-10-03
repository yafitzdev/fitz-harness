/** Stable IDs are persisted; names can change without invalidating preferences. */
export const DESIGNS = [
  { id: "original", label: "Original", stylesheet: "tokens.css" },
  { id: "design-2", label: "Design 2", stylesheet: "design-2.css" },
] as const;
export type DesignId = typeof DESIGNS[number]["id"];
export const DEFAULT_DESIGN: DesignId = "original";
export const DESIGN_STORAGE_KEY = "fitz.appearance.design";
export type DesignStorage = Pick<Storage, "getItem" | "setItem">;

export function resolveDesignId(value: unknown): DesignId {
  return DESIGNS.find(design => design.id === value)?.id ?? DEFAULT_DESIGN;
}

export function readSavedDesign(storage?: Pick<Storage, "getItem">): DesignId {
  try { return resolveDesignId((storage ?? window.localStorage).getItem(DESIGN_STORAGE_KEY)); }
  catch { return DEFAULT_DESIGN; }
}

/** Runs in the head before CSS paints as well as during renderer initialization. */
export function restoreDesign(root: HTMLElement, storage?: Pick<Storage, "getItem">): DesignId {
  const id = readSavedDesign(storage);
  root.dataset.design = id;
  return id;
}
