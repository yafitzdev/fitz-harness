import { DESIGNS, DESIGN_STORAGE_KEY, resolveDesignId, restoreDesign, type DesignStorage } from "./designs.js";

/** Device-local preference shared by Electron windows or same-origin web tabs. */
export function bindDesignSelector(select: HTMLSelectElement, status: HTMLElement, storage?: DesignStorage): () => void {
  const root = document.documentElement;
  let saved: DesignStorage | undefined;
  try { saved = storage ?? window.localStorage; } catch { /* switching still works without storage */ }
  select.replaceChildren(...DESIGNS.map(design => {
    const option = document.createElement("option");
    option.value = design.id; option.textContent = design.label;
    return option;
  }));
  select.value = restoreDesign(root, saved);
  const changed = () => {
    const id = resolveDesignId(select.value);
    select.value = id;
    root.dataset.design = id;
    try {
      if (!saved) throw new Error("Design storage unavailable");
      saved.setItem(DESIGN_STORAGE_KEY, id);
      status.textContent = "";
    } catch { status.textContent = "Design changed, but this device could not save your preference."; }
  };
  const external = (event: StorageEvent) => {
    if (event.key !== DESIGN_STORAGE_KEY && event.key !== null) return;
    if (event.storageArea && event.storageArea !== saved) return;
    // Read the current value, not an older queued event's newValue.
    select.value = restoreDesign(root, saved);
    status.textContent = "";
  };
  select.addEventListener("change", changed);
  window.addEventListener("storage", external);
  return () => { select.removeEventListener("change", changed); window.removeEventListener("storage", external); };
}
