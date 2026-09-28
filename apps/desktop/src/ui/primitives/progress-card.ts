import { createProgressBar, updateProgressBar, type ProgressBarOptions } from "./progress-bar.js";
import { svgIcon } from "./dom.js";

export interface ProgressStep {
  id: string;
  label: string;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  detail?: string | undefined;
  depth?: number;
}

export interface ProgressCardState {
  title: string;
  detail: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  fraction?: number | undefined;
  steps?: readonly ProgressStep[];
  actions?: readonly HTMLElement[];
  content?: HTMLElement;
  onExpand?: (() => void) | undefined;
}

const states = new WeakMap<HTMLElement, ProgressCardState>();
const wired = new WeakSet<HTMLElement>();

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

/** Complete job presentation: status, title, detail, actions, disclosure,
 * ordered steps, custom details, and progress. Callers supply data and actions. */
export function renderProgressCard(card: HTMLElement, state: ProgressCardState): void {
  const previousState = states.get(card);
  states.set(card, state);
  card.classList.add("progress-card", "progress-card-view");
  card.dataset.progressStatus = state.status;
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  if (!wired.has(card)) {
    wired.add(card);
    const toggle = (event: Event) => {
      if ((event.target as Element).closest("button, input, textarea, select, label, form, a")) return;
      setProgressCardExpanded(card, !card.classList.contains("open"));
    };
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.target !== card) return;
      event.preventDefault();
      toggle(event);
    });
  }
  const previousBar = card.querySelector<HTMLElement>(":scope > .progress-card-progress");
  const previousIcon = card.querySelector<HTMLElement>(":scope > .progress-card-icon");
  const animate = (status: ProgressCardState["status"] | undefined) => status === "running" || status === "queued";
  const retainedIcon = previousState?.status === state.status || (animate(previousState?.status) && animate(state.status)) ? previousIcon : null;
  // Keep the animated bar connected. Removing and re-appending the same node
  // restarts its CSS animation on every health/progress poll.
  for (const child of [...card.childNodes]) if (child !== previousBar && child !== retainedIcon) child.remove();
  const body = document.createDocumentFragment();
  const icon = document.createElement("span");
  icon.className = "progress-card-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.append(svgIcon(state.status === "completed" ? '<path d="m4 10 4 4 8-9"></path>'
    : state.status === "failed" || state.status === "cancelled" ? '<path d="m5 5 10 10M15 5 5 15"></path>'
      : '<circle cx="10" cy="10" r="7"></circle>'));
  const copy = document.createElement("span");
  copy.className = "progress-card-copy";
  const title = document.createElement("strong");
  title.textContent = state.title;
  const detail = document.createElement("small");
  detail.textContent = state.detail;
  detail.title = state.detail;
  copy.append(title, detail);
  const chevron = document.createElement("span");
  chevron.className = "progress-card-chevron";
  chevron.append(svgIcon('<path d="m8 5.5 4.5 4.5L8 14.5"></path>'));
  const actions = document.createElement("span");
  actions.className = "progress-card-actions";
  actions.append(...(state.actions ?? []));
  if (!retainedIcon) body.append(icon);
  body.append(copy, chevron, actions);
  if (state.steps?.length) {
    const steps = document.createElement("ol");
    steps.className = "progress-card-steps progress-card-details";
    steps.setAttribute("aria-label", "Progress steps");
    for (const step of state.steps) {
      const item = document.createElement("li");
      item.dataset.stepId = step.id;
      item.dataset.status = step.status;
      if (step.depth) item.dataset.depth = String(step.depth);
      const marker = document.createElement("span");
      marker.className = "progress-step-marker";
      marker.textContent = step.status === "completed" ? "✓" : step.status === "failed" ? "×" : step.status === "skipped" ? "–" : "○";
      marker.setAttribute("aria-label", step.status);
      const label = document.createElement("span");
      label.textContent = step.label;
      item.append(marker, label);
      if (step.detail) { const detail = document.createElement("small"); detail.textContent = step.detail; item.append(detail); }
      if (step.status === "running") item.setAttribute("aria-current", "step");
      steps.append(item);
    }
    body.append(steps);
  }
  if (state.content) { state.content.classList.add("progress-card-details"); body.append(state.content); }
  card.insertBefore(body, previousBar);
  if (state.status === "running" || state.status === "queued") {
    updateProgressCard(card, { label: state.detail, fraction: state.fraction });
  } else previousBar?.remove();
  setProgressCardExpanded(card, card.classList.contains("open"), false);
}

export function setProgressCardExpanded(card: HTMLElement, open: boolean, notify = true): void {
  card.classList.toggle("open", open);
  card.setAttribute("aria-expanded", String(open));
  for (const details of card.querySelectorAll<HTMLElement>(":scope > .progress-card-details")) details.hidden = !open;
  if (open && notify) states.get(card)?.onExpand?.();
}
