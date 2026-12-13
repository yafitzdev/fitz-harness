// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindDesignSelector } from "./design-selector.js";
import { DESIGNS, DESIGN_STORAGE_KEY, readSavedDesign, resolveDesignId, restoreDesign, type DesignStorage } from "./designs.js";

let select: HTMLSelectElement;
let status: HTMLElement;
let values: Map<string, string>;
let storage: DesignStorage;
let cleanup: (() => void) | undefined;
beforeEach(() => {
  select = document.createElement("select"); status = document.createElement("small");
  document.body.append(select, status);
  values = new Map();
  storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } };
});
afterEach(() => {
  cleanup?.(); cleanup = undefined; document.body.replaceChildren();
  document.documentElement.removeAttribute("data-design"); vi.restoreAllMocks();
});
function choose(id: string) { select.value = id; select.dispatchEvent(new Event("change", { bubbles: true })); }
function external(key: string | null = DESIGN_STORAGE_KEY, newValue: string | null = null) {
  window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
}

describe("design preference", () => {
  it("uses stable, unique IDs and falls back for missing or obsolete preferences", () => {
    expect(new Set(DESIGNS.map(design => design.id)).size).toBe(DESIGNS.length);
    for (const value of [undefined, null, "removed", "", {}, "DESIGN-2"]) expect(resolveDesignId(value)).toBe("original");
    expect(resolveDesignId("design-2")).toBe("design-2");
    expect(readSavedDesign(storage)).toBe("original");
    values.set(DESIGN_STORAGE_KEY, "obsolete"); expect(readSavedDesign(storage)).toBe("original");
  });
  it("restores the root before styles paint and handles blocked reads", () => {
    values.set(DESIGN_STORAGE_KEY, "design-2");
    expect(restoreDesign(document.documentElement, storage)).toBe("design-2");
    expect(document.documentElement.dataset.design).toBe("design-2");
    expect(readSavedDesign({ getItem: () => { throw new Error("blocked"); } })).toBe("original");
  });
  it("restores, switches immediately and remembers only the appearance preference", () => {
    values.set(DESIGN_STORAGE_KEY, "design-2"); values.set("other.setting", "unchanged");
    cleanup = bindDesignSelector(select, status, storage);
    expect([...select.options].map(option => [option.value, option.textContent])).toEqual(DESIGNS.map(design => [design.id, design.label]));
    expect(select.value).toBe("design-2");
    choose("original");
    expect(document.documentElement.dataset.design).toBe("original");
    expect(readSavedDesign(storage)).toBe("original");
    choose("design-2");
    expect(document.documentElement.dataset.design).toBe("design-2");
    expect(readSavedDesign(storage)).toBe("design-2");
    expect(status.textContent).toBe(""); expect(values.get("other.setting")).toBe("unchanged");
  });
  it("keeps switching functional and reports persistence failures", () => {
    cleanup = bindDesignSelector(select, status, { ...storage, setItem: () => { throw new Error("quota"); } });
    choose("design-2");
    expect(document.documentElement.dataset.design).toBe("design-2");
    expect(status.textContent).toContain("could not save");
  });
  it("works even when accessing localStorage is denied", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => { throw new Error("denied"); });
    cleanup = bindDesignSelector(select, status);
    expect(select.value).toBe("original"); choose("design-2");
    expect(document.documentElement.dataset.design).toBe("design-2");
    expect(status.textContent).toContain("could not save");
  });
  it("synchronizes current preferences across windows, ignores unrelated events and handles clearing", () => {
    cleanup = bindDesignSelector(select, status, storage);
    values.set(DESIGN_STORAGE_KEY, "design-2"); external("other.setting", "design-2");
    expect(select.value).toBe("original");
    window.dispatchEvent(new StorageEvent("storage", { key: DESIGN_STORAGE_KEY, storageArea: window.sessionStorage }));
    expect(select.value).toBe("original");
    external(DESIGN_STORAGE_KEY, "original"); // queued event must not replace the newer stored value
    expect(select.value).toBe("design-2"); expect(document.documentElement.dataset.design).toBe("design-2");
    values.clear(); external(null);
    expect(select.value).toBe("original"); expect(document.documentElement.dataset.design).toBe("original");
  });
  it("removes both listeners on cleanup", () => {
    cleanup = bindDesignSelector(select, status, storage); cleanup();
    choose("design-2"); expect(values.has(DESIGN_STORAGE_KEY)).toBe(false);
    values.set(DESIGN_STORAGE_KEY, "design-2"); external();
    expect(document.documentElement.dataset.design).toBe("original");
  });
});
