export interface ProgressBarOptions {
  label: string;
  /** Current phase progress, from 0 to 1. Omit when no measurement exists. */
  fraction?: number | undefined;
  className?: string;
}

/** Shared progress indicator for engine startup and media generation. */
export function createProgressBar({ label, fraction, className }: ProgressBarOptions): HTMLElement {
  const bar = document.createElement("div");
  bar.className = `progress-bar${className ? ` ${className}` : ""}`;
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  updateProgressBar(bar, { label, fraction });
  return bar;
}

/** Update in place so indeterminate animation remains smooth across polls. */
export function updateProgressBar(bar: HTMLElement, { label, fraction }: ProgressBarOptions): void {
  bar.setAttribute("aria-label", label);
  if (typeof fraction === "number" && Number.isFinite(fraction)) {
    const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    bar.style.setProperty("--progress", `${percent}%`);
    bar.setAttribute("aria-valuenow", String(percent));
    bar.classList.remove("indeterminate");
  } else {
    bar.style.removeProperty("--progress");
    bar.removeAttribute("aria-valuenow");
    bar.classList.add("indeterminate");
  }
}
