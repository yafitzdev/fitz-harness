import { createProgressBar, updateProgressBar, type ProgressBarOptions } from "./progress-bar.js";

/** Card and bottom-edge progress indicator shared by media jobs and startup. */
export function createProgressCard(className: string): HTMLElement {
  const card = document.createElement("article");
  card.className = `message progress-card ${className}`;
  return card;
}

export function updateProgressCard(card: HTMLElement, options: ProgressBarOptions): HTMLElement {
  const bar = card.querySelector<HTMLElement>(":scope > .progress-card-progress")
    ?? createProgressBar({ ...options, className: "progress-card-progress" });
  updateProgressBar(bar, options);
  if (bar.parentElement !== card) card.append(bar);
  return bar;
}
