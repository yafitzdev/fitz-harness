import { describe, expect, it } from "vitest";
import { advanceConversationRunState, conversationRunState, initialConversationRunState } from "./agent.js";

describe("ConversationRunState", () => {
  it("reduces queue, startup, and terminal events into one serializable lifecycle", () => {
    let state = initialConversationRunState("run-1", "2026-09-27T10:00:00.000Z");
    state = advanceConversationRunState(state, event(1, "run.started", "2026-09-27T10:00:01.000Z", {}));
    state = advanceConversationRunState(state, event(2, "model.startup.updated", "2026-09-27T10:00:02.000Z", {
      phase: "engine", steps: [{ id: "weights", label: "Loading weights", status: "running" }], progress: { completed: 5, total: 10 },
    }));
    state = advanceConversationRunState(state, event(3, "model.startup.updated", "2026-09-27T10:00:03.000Z", {
      phase: "first-token", steps: [{ id: "weights", label: "Loading weights", status: "completed" }],
    }));
    state = advanceConversationRunState(state, event(9, "run.completed", "2026-09-27T10:00:09.000Z", {}));

    expect(state).toEqual(expect.objectContaining({
      runId: "run-1", status: "completed", completedAt: "2026-09-27T10:00:09.000Z", eventSequence: 9,
      startup: expect.objectContaining({ status: "completed", phase: "first-token", detail: "First token received" }),
    }));
    expect(conversationRunState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("preserves first-token startup state across later model requests", () => {
    let state = initialConversationRunState("run-1", "2026-09-27T10:00:00.000Z");
    state = advanceConversationRunState(state, event(2, "model.startup.updated", "2026-09-27T10:00:02.000Z", { phase: "first-token", steps: [] }));
    const afterToolLoop = advanceConversationRunState(state, event(20, "model.startup.updated", "2026-09-27T10:01:00.000Z", { phase: "engine", steps: [{ id: "old", label: "Wrong request", status: "failed" }] }));
    expect(afterToolLoop).toBe(state);
  });

  it("uses the first visible response as the durable startup boundary when no explicit first-token event arrives", () => {
    let state = initialConversationRunState("run-1", "2026-09-27T10:00:00.000Z");
    state = advanceConversationRunState(state, event(1, "run.started", "2026-09-27T10:00:01.000Z", {}));
    state = advanceConversationRunState(state, event(2, "reasoning.delta", "2026-09-27T10:00:02.000Z", { text: "Thinking" }));

    expect(state.startup).toEqual(expect.objectContaining({ status: "completed", phase: "first-token", detail: "First token received" }));
    expect(state.eventSequence).toBe(2);
  });
});

function event(sequence: number, type: Parameters<typeof advanceConversationRunState>[1]["type"], timestamp: string, data: Record<string, unknown>) {
  return { runId: "run-1", sequence, type, timestamp, data };
}
