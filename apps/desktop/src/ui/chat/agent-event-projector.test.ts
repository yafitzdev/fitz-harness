// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { AgentEventProjector, type AgentEventProjectorOptions, type AgentRunActivity } from "./agent-event-projector.js";

function setup(overrides: Partial<AgentEventProjectorOptions> = {}) {
  const messages = document.createElement("main");
  const activityRoot = document.createElement("div");
  const assistant = document.createElement("article");
  const reasoning = document.createElement("div");
  const approval = document.createElement("section");
  const tool = document.createElement("div");
  tool.dataset.toolCallId = "restored-tool";
  tool.dataset.toolName = "read";
  const activity: AgentRunActivity = {
    appendRun: vi.fn(() => activityRoot),
    setRun: vi.fn(),
    setStartup: vi.fn(),
    finishStartup: vi.fn(),
    appendContext: vi.fn(() => document.createElement("div")),
    markAssistantAsCommentary: vi.fn(),
    appendReasoning: vi.fn(() => reasoning),
    appendReasoningDelta: vi.fn(),
    completeReasoning: vi.fn(),
    appendApproval: vi.fn(() => approval),
    resolveApproval: vi.fn(),
    appendTool: vi.fn(() => tool),
    completeTool: vi.fn(),
    finishWork: vi.fn(),
  };
  const calls = {
    appendAssistant: vi.fn(() => assistant),
    appendAssistantDelta: vi.fn(),
    replaceAssistant: vi.fn(),
    appendSystem: vi.fn(),
    appendChangeSummary: vi.fn(),
    registerGeneratedFile: vi.fn(),
    addTokenEstimate: vi.fn(),
    setStatus: vi.fn(),
    setEngineState: vi.fn(),
    updatePlan: vi.fn(),
    clearPlan: vi.fn(),
    findApproval: vi.fn(() => undefined),
    findTool: vi.fn(() => undefined),
    onMediaJobSubmitted: vi.fn(),
    yieldToPaint: vi.fn(async () => undefined),
  };
  const options: AgentEventProjectorOptions = {
    runId: "run-1",
    startedAt: 100,
    activityRoot,
    messages,
    activity,
    ...calls,
    ...overrides,
  };
  return { projector: new AgentEventProjector(options), activity, activityRoot, assistant, reasoning, approval, tool, calls, messages };
}

describe("AgentEventProjector", () => {
  it("shows progress-check status and preserves the verdict in the work stream", async () => {
    const { projector, activity, calls } = setup();
    await projector.apply({ sequence: 1, type: "run.progress", data: { step: 50, source: "judge", verdict: "checking", reason: "Checking", evidenceSteps: [] } });
    expect(calls.setStatus).toHaveBeenLastCalledWith("Checking progress", "active");
    expect(activity.appendReasoning).not.toHaveBeenCalled();
    await projector.apply({ sequence: 2, type: "run.progress", data: { step: 50, source: "judge", verdict: "wrap_up", reason: "Repeated exploration", evidenceSteps: [49] } });
    expect(calls.setStatus).toHaveBeenLastCalledWith("Wrapping up", "active");
    expect(activity.appendReasoningDelta).toHaveBeenCalledWith(expect.anything(), "Progress check: wrapping up · step 50. Repeated exploration");
    expect(activity.completeReasoning).toHaveBeenCalled();
    expect(calls.addTokenEstimate).not.toHaveBeenCalled();
  });
  it("renders a genuine subsequent model load after the first response", async () => {
    const { projector, activity } = setup();
    await projector.apply({ sequence: 1, type: "run.started", data: {} });
    await projector.apply({ sequence: 2, type: "model.startup.updated", data: { phase: "first-token", loadId: "first", steps: [] } });
    await projector.apply({ sequence: 3, type: "model.startup.updated", data: { phase: "engine", loadId: "replacement", steps: [{ id: "weights-0", label: "Loading", status: "running" }] } });
    expect(activity.setStartup).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ phase: "engine", loadId: "replacement" }));
  });
  it("continues from the restored canonical lifecycle instead of reconstructing state from DOM", async () => {
    const initialRunState = {
      version: 1 as const,
      runId: "run-1",
      startedAt: "2026-09-27T10:00:00.000Z",
      updatedAt: "2026-09-27T10:00:03.000Z",
      eventSequence: 5,
      status: "running" as const,
      startup: { status: "completed" as const, phase: "first-token" as const, steps: [], detail: "First token received" },
    };
    const { projector, activity } = setup({ initialRunState });

    await projector.apply({ sequence: 6, timestamp: "2026-09-27T10:00:04.000Z", type: "model.startup.updated", data: { phase: "engine", steps: [{ id: "stale", label: "Stale", status: "failed" }] } });
    await projector.apply({ sequence: 10, timestamp: "2026-09-27T10:00:10.000Z", type: "run.completed", data: {} });

    expect(activity.setStartup).not.toHaveBeenCalled();
    expect(activity.finishStartup).not.toHaveBeenCalled();
    expect(activity.finishWork).toHaveBeenCalledWith("2026-09-27T10:00:10.000Z");
  });

  it("applies completed final usage from the terminal event", async () => {
    const onFinalUsage = vi.fn();
    const { projector } = setup({ onFinalUsage });
    const usage = { id: "request-1", runId: "run-1", kind: "chat", status: "completed", routeId: "default", executionLane: "gpu", enqueuedAt: "now", completedAt: "now" };

    await projector.apply({ sequence: 1, type: "run.completed", data: { usage } });

    expect(onFinalUsage).toHaveBeenCalledWith("run-1", usage);
    expect(projector.hasInlineUsage).toBe(true);
  });

  it("reuses a restored pending approval when its request is replayed", async () => {
    const { projector, calls, activity, messages } = setup();
    const restored = document.createElement("section");
    restored.dataset.approvalId = "approval-restored";
    messages.append(restored);
    calls.findApproval.mockReturnValue(restored);

    await projector.apply({ sequence: 10, type: "tool.approval.requested", data: { approvalId: "approval-restored", toolName: "write", input: { path: "file.txt" } } });
    await projector.apply({ sequence: 11, type: "tool.approval.resolved", data: { approvalId: "approval-restored", decision: "approved" } });

    expect(activity.appendApproval).not.toHaveBeenCalled();
    expect(activity.resolveApproval).toHaveBeenCalledWith(restored, "approved");
  });

  it("projects queue, native reasoning, steering, and assistant output as one state machine", async () => {
    const { projector, activity, assistant, reasoning, calls } = setup();

    await projector.apply({ sequence: 1, type: "run.queue.updated", data: { status: "queued", position: 2 } });
    expect(projector.queued).toBe(true);
    await projector.apply({ sequence: 2, type: "run.started", data: {} });
    expect(projector.queued).toBe(false);
    await projector.apply({ sequence: 3, type: "reasoning.delta", data: { text: "Plan " } });
    await projector.apply({ sequence: 4, type: "reasoning.delta", data: { text: "first." } });
    await projector.apply({ sequence: 5, type: "reasoning.completed", data: {} });
    await projector.apply({ sequence: 6, type: "assistant.delta", timestamp: "now", data: { text: "Done", requestId: "request-6" } });

    expect(activity.setRun).toHaveBeenCalledWith(expect.any(HTMLElement), "Queued · 1 ahead", 100);
    expect(activity.appendReasoningDelta).toHaveBeenNthCalledWith(1, reasoning, "Plan ");
    expect(activity.appendReasoningDelta).toHaveBeenNthCalledWith(2, reasoning, "first.");
    expect(activity.completeReasoning).toHaveBeenCalledWith(reasoning);
    expect(calls.appendAssistantDelta).toHaveBeenCalledWith(assistant, "Done");
    expect(calls.appendAssistant).toHaveBeenCalledWith("run-1", "now", "request-6");
    expect(projector.hasOpenOutput).toBe(true);
  });

  it("keeps plan calls out of the tool feed and tracks changed files for completion", async () => {
    const { projector, activity, calls, tool } = setup();
    const plan = { details: { plan: { revision: 3, items: [] } } };

    await projector.apply({ sequence: 1, type: "tool.started", data: { toolName: "agent_plan", toolCallId: "plan-1", input: { action: "update" } } });
    await projector.apply({ sequence: 2, type: "tool.completed", data: { toolCallId: "plan-1", result: plan } });
    await projector.apply({ sequence: 3, timestamp: "tool-start", type: "tool.started", data: { toolName: "write", toolCallId: "write-1", input: { path: "src/new.ts" } } });
    await projector.apply({ sequence: 4, timestamp: "tool-end", type: "tool.completed", data: { toolCallId: "write-1", result: "ok", isError: false } });
    await projector.apply({ sequence: 5, timestamp: "run-end", type: "run.completed", data: {} });

    expect(activity.appendTool).toHaveBeenCalledWith("write", { path: "src/new.ts" }, "write-1", true, "tool-start");
    expect(activity.completeTool).toHaveBeenCalledWith(tool, "write", { path: "src/new.ts" }, "ok", false, "tool-end");
    expect(calls.updatePlan).toHaveBeenCalledWith(plan);
    expect(calls.registerGeneratedFile).toHaveBeenCalledWith("src/new.ts", "created");
    expect(calls.appendChangeSummary).toHaveBeenCalledWith([{ path: "src/new.ts", action: "created" }]);
    expect(activity.finishWork).toHaveBeenCalledWith("run-end");
    expect(projector.done).toBe(true);
  });

  it("reconciles a durable final answer and ignores events after terminal state", async () => {
    const loadFinalAssistant = vi.fn(async () => ({ text: "Durable answer", createdAt: "now" }));
    const { projector, calls, assistant } = setup({ loadFinalAssistant });

    await projector.apply({ sequence: 1, type: "run.completed", data: {} });
    await projector.apply({ sequence: 2, type: "assistant.delta", data: { text: "late event" } });

    expect(loadFinalAssistant).toHaveBeenCalledWith("run-1");
    expect(calls.appendAssistant).toHaveBeenCalledWith("run-1", "now", undefined);
    expect(calls.appendAssistantDelta).toHaveBeenCalledWith(assistant, "Durable answer");
    expect(calls.clearPlan).toHaveBeenCalledOnce();
    expect(calls.appendAssistantDelta).toHaveBeenCalledTimes(1);
  });

  it("finishes the run before durable answer reconciliation resolves", async () => {
    let resolveFinal!: (value: { text: string }) => void;
    const loadFinalAssistant = vi.fn(() => new Promise<{ text: string }>((resolve) => { resolveFinal = resolve; }));
    const { projector, calls, activity, assistant } = setup({ loadFinalAssistant });

    await projector.apply({ sequence: 1, timestamp: "run-end", type: "run.completed", data: {} });

    expect(projector.done).toBe(true);
    expect(calls.setStatus).toHaveBeenLastCalledWith("Ready", "idle");
    expect(activity.finishWork).toHaveBeenCalledWith("run-end");
    expect(calls.clearPlan).toHaveBeenCalledOnce();
    expect(calls.appendAssistant).not.toHaveBeenCalled();

    resolveFinal({ text: "Recovered later" });
    await vi.waitFor(() => expect(calls.appendAssistant).toHaveBeenCalledWith("run-1", undefined, undefined));
    expect(calls.appendAssistantDelta).toHaveBeenCalledWith(assistant, "Recovered later");
  });

  it("resolves restored approvals and tools, and hands media jobs to their lifecycle", async () => {
    const { projector, activity, calls, messages, tool } = setup();
    const restoredApproval = document.createElement("section");
    restoredApproval.dataset.approvalId = "approval-1";
    messages.append(restoredApproval);
    calls.findApproval.mockReturnValue(restoredApproval);
    calls.findTool.mockReturnValue({ row: tool, toolName: "read", input: { path: "README.md" } });

    await projector.apply({ sequence: 1, type: "tool.approval.resolved", data: { approvalId: "approval-1", decision: "approved" } });
    await projector.apply({ sequence: 2, type: "tool.completed", data: { toolCallId: "restored-tool", result: "contents", isError: false } });
    calls.findTool.mockReturnValue(undefined);
    await projector.apply({ sequence: 3, type: "tool.completed", data: { toolCallId: "media-1", toolName: "generate_image", result: { details: { mediaJobId: "job-1" } } } });

    expect(activity.resolveApproval).toHaveBeenCalledWith(restoredApproval, "approved");
    expect(activity.completeTool).toHaveBeenCalledWith(tool, "read", { path: "README.md" }, "contents", false, undefined);
    expect(calls.onMediaJobSubmitted).toHaveBeenCalledWith("job-1", "generate_image");
    expect(projector.mediaHandedOff).toBe(true);
  });
});

it("continues restored partial text in the same node and ignores already projected events", async () => {
  const messages = document.createElement("main"); const row = document.createElement("div");
  row.dataset.streamRun = "run-1"; row.dataset.streamKind = "message"; row.dataset.streamText = "hello"; messages.append(row);
  const state = { version: 1 as const, runId: "run-1", startedAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), eventSequence: 5, status: "running" as const, startup: { status: "completed" as const, phase: "first-token" as const, steps: [] } };
  const { projector, calls } = setup({ messages, initialRunState: state });
  await projector.apply({ sequence: 5, type: "assistant.delta", data: { text: "hello" } });
  await projector.apply({ sequence: 6, type: "assistant.delta", data: { text: " world" } });
  expect(calls.appendAssistant).not.toHaveBeenCalled();
  expect(calls.appendAssistantDelta).toHaveBeenCalledExactlyOnceWith(row, " world");
});
