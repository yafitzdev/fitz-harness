// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { StartupTimeline } from "./startup-timeline.js";

describe("StartupTimeline", () => {
  it("preserves measured loading progress through admission and keeps the animation connected", () => {
    const card = document.createElement("article");
    document.body.append(card);
    const timeline = new StartupTimeline(card);
    timeline.update({ phase: "engine", loadId: "load-1", admitted: false, steps: [], progress: { phase: "weights", completed: 6, total: 10 } });
    const bar = card.querySelector(".progress-card-progress")!;
    const spinner = card.querySelector(".progress-card-icon")!;
    const observer = new MutationObserver(() => undefined);
    observer.observe(card, { childList: true });
    timeline.label("Queued (position 1)");
    timeline.label("Working");
    timeline.update({ phase: "engine", loadId: "load-1", steps: [] });
    expect(card.querySelector(".progress-card-progress")).toBe(bar);
    expect(observer.takeRecords().some((record) => [...record.removedNodes].includes(bar))).toBe(false);
    expect(card.querySelector(".progress-card-icon")).toBe(spinner);
    expect(card.textContent).toContain("59%");
    expect(timeline.workLabel).toBe("Loading model");
    observer.disconnect(); card.remove();
  });

  it("distinguishes warm prompt processing and ignores stale loading polls", () => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    timeline.update({ phase: "prompt", steps: [] });
    timeline.label("Queued");
    timeline.update({ phase: "engine", steps: [] });
    expect(card.hidden).toBe(true);
    expect(card.querySelector("strong")).toBeNull();
    expect(card.textContent).not.toContain("Loading model");
    expect(timeline.workLabel).toBe("Waiting for first token");
  });

  it("resets only for a genuinely new load and rejects retired load updates", () => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    timeline.update({ phase: "engine", loadId: "old", steps: [{ id: "old-step", label: "Old load", status: "running" }] });
    timeline.update({ phase: "prompt", loadId: "old", steps: [] });
    timeline.update({ phase: "engine", loadId: "new", steps: [{ id: "new-step", label: "New load", status: "running" }] });
    timeline.update({ phase: "engine", loadId: "old", steps: [] });
    expect(card.textContent).toContain("New load");
    expect(card.textContent).not.toContain("Old load");
    timeline.finish("failed", "Failed to start");
    timeline.update({ phase: "prompt", loadId: "new", steps: [] });
    expect(card.dataset.progressStatus).toBe("failed");
  });

  it("uses cumulative stages and never reaches 100 before host readiness", () => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    const values: number[] = [];
    for (const [phase, completed, total] of [
      ["opening_artifact", 0, 0], ["loading_weights", 0, 100],
      ["loading_weights", 60, 100], ["loading_weights", 100, 100],
      ["pinning_host_state", 0, 0], ["pinning_host_kv", 0, 0],
      ["preparing_cuda_graphs", 0, 0], ["ready", 1, 1],
    ] as const) {
      timeline.update({ phase: "engine", loadId: "load", steps: [{ id: "weights-0", label: "Initialize", status: "running" }], progress: { phase, completed, total } });
      expect(card.hidden).toBe(false);
      values.push(Number(card.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")));
    }
    expect(values).toEqual([5, 50, 65, 75, 75, 82, 89, 99]);
    timeline.update({ phase: "engine", loadId: "load", steps: [{ id: "capacity", label: "Checking capacity", status: "running" }] });
    expect(card.textContent).toContain("99%");
    timeline.update({ phase: "engine", loadId: "load", steps: [{ id: "ready", label: "Model ready", status: "completed" }] });
    expect(card.hidden).toBe(false);
    expect(card.textContent).toContain("100% · Model ready");
    timeline.update({ phase: "prompt", steps: [] });
    expect(card.hidden).toBe(false);
    expect(card.querySelector('[data-status="running"]')).toBeNull();
  });

  it("never creates a card for submission or warm requests", () => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    for (const label of ["Preparing conversation", "Queued", "Working", "Thinking", "Loading model"]) {
      timeline.label(label);
      expect(card.hidden).toBe(true);
    }
    timeline.update({ phase: "engine", steps: [] });
    expect(card.hidden).toBe(true);
    timeline.update({ phase: "first-token", steps: [{ id: "ready", label: "Model ready", status: "completed" }] });
    timeline.finish("completed");
    expect(card.hidden).toBe(true);
    expect(card.childElementCount).toBe(0);
  });

  it.each(["engine", "prompt", "first-token"] as const)("restores completed load history from a %s snapshot", (phase) => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    timeline.update({ phase, loadId: "historical", steps: [{ id: "ready", label: "Model ready", status: "completed" }] });
    expect(card.hidden).toBe(false);
    expect(card.dataset.progressStatus).toBe("completed");
    expect(card.textContent).toContain("100% · Model ready");
    expect(card.querySelector('[data-step-id="ready"]')?.getAttribute("data-status")).toBe("completed");
  });

  it("does not rewind on retry or progress-free polling, and stops on cancellation", () => {
    const card = document.createElement("article");
    const timeline = new StartupTimeline(card);
    timeline.update({ phase: "engine", loadId: "load", steps: [], progress: { phase: "loading_weights", completed: 100, total: 100 } });
    timeline.update({ phase: "engine", loadId: "load", steps: [{ id: "weights-1", label: "Retry", status: "running" }], progress: { phase: "opening_artifact", completed: 0, total: 0 } });
    timeline.update({ phase: "engine", loadId: "load", steps: [] });
    expect(card.textContent).toContain("75%");
    timeline.finish("cancelled");
    expect(card.hidden).toBe(false);
    expect(card.textContent).not.toContain("100%");
  });
});
