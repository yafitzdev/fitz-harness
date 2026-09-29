import { describe, expect, it, vi } from "vitest";
import { createProgressJudge, parseProgressVerdict, RunProgressMonitor, type ProgressCheckInput } from "./progress-check.js";

const signal = () => new AbortController().signal;
const continuing = { verdict: "continue" as const, reason: "New evidence resolves an outstanding question.", evidenceSteps: [] };

describe("run progress monitor", () => {
  it("checks at 50/75/100/125, allows 150 work rounds, and allows exactly one final round", async () => {
    const judge = vi.fn(async () => continuing);
    const emit = vi.fn();
    const monitor = new RunProgressMonitor({ query: "work", judge, emit });
    for (let step = 1; step <= 150; step++) {
      expect(await monitor.beforeRound(signal())).toBe("work");
      monitor.observe({ type: "tool.started", toolCallId: String(step), toolName: step % 2 ? "agent_plan" : "read", input: { step } });
      monitor.observe({ type: "tool.completed", toolCallId: String(step), toolName: "read", result: "denied", isError: true });
    }
    expect(judge.mock.calls.map((args) => (args as unknown as [ProgressCheckInput])[0].step)).toEqual([50, 75, 100, 125]);
    expect(await monitor.beforeRound(signal())).toBe("wrap_up");
    expect(monitor.stop).toMatchObject({ step: 150, source: "step_limit" });
    await expect(monitor.beforeRound(signal())).rejects.toThrow("already attempted");
  });

  it("sends five detailed steps, an earlier action log, plan and steering; keeps prior verdict", async () => {
    const inputs: ProgressCheckInput[] = [];
    const monitor = new RunProgressMonitor({ query: "get familiar", checkpoints: [8, 10], plan: () => ({ status: "active", items: ["review"] }),
      judge: async (input) => { inputs.push(input); return continuing; }, emit: vi.fn() });
    for (let step = 1; step <= 11; step++) {
      await monitor.beforeRound(signal());
      monitor.observe({ type: "tool.started", toolCallId: String(step), toolName: "read", input: { path: `file${step}` } });
      monitor.observe({ type: "tool.completed", toolCallId: String(step), toolName: "read", result: { content: [{ type: "text", text: "finding" }, { type: "image", data: "NEVER_COPY_IMAGE" }] } });
      if (step === 3) monitor.observe({ type: "user.steer", text: "focus on tests" });
    }
    expect(inputs[0]?.recentSteps.map((step) => step.step)).toEqual([4, 5, 6, 7, 8]);
    expect(inputs[0]?.actionLog).toHaveLength(8);
    expect(inputs[0]?.steering).toEqual(["focus on tests"]);
    expect(inputs[0]?.plan).toContain("review");
    expect(JSON.stringify(inputs)).not.toContain("NEVER_COPY_IMAGE");
    expect(inputs[1]?.actionLog.map((step) => step.step)).toEqual([9, 10]);
    expect(inputs[1]?.previous).toMatchObject({ step: 8, verdict: "continue" });
  });

  it("stops for a supported wrap-up verdict, not just identical calls", async () => {
    const monitor = new RunProgressMonitor({ query: "overview", checkpoints: [2], emit: vi.fn(),
      judge: async () => ({ verdict: "wrap_up", reason: "Enough evidence for overview; continued unrelated browsing.", evidenceSteps: [1, 2] }) });
    await monitor.beforeRound(signal());
    monitor.observe({ type: "tool.started", toolCallId: "a", toolName: "read", input: { path: "a" } });
    await monitor.beforeRound(signal());
    monitor.observe({ type: "tool.started", toolCallId: "b", toolName: "read", input: { path: "b" } });
    expect(await monitor.beforeRound(signal())).toBe("wrap_up");
    expect(monitor.stop?.source).toBe("judge");
  });

  it.each(["error", "invalid", "timeout"])("fails open for %s but never bypasses the ceiling", async (mode) => {
    const emit = vi.fn();
    const monitor = new RunProgressMonitor({ query: "work", checkpoints: [1], maxSteps: 2, timeoutMs: 5, emit,
      judge: async () => {
        if (mode === "error") throw new Error("HTTP failure");
        if (mode === "timeout") return new Promise(() => undefined);
        return { verdict: "wrap_up", reason: "unsupported", evidenceSteps: [999] };
      } });
    expect(await monitor.beforeRound(signal())).toBe("work");
    expect(await monitor.beforeRound(signal())).toBe("work");
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ verdict: "unavailable" }));
    expect(await monitor.beforeRound(signal())).toBe("wrap_up");
  });

  it("cancels an in-flight judge without treating user cancellation as a check failure", async () => {
    const controller = new AbortController();
    let judgeSignal: AbortSignal | undefined;
    const monitor = new RunProgressMonitor({ query: "work", checkpoints: [1], emit: vi.fn(), judge: async (_input, inputSignal) => {
      judgeSignal = inputSignal;
      return new Promise(() => undefined);
    } });
    await monitor.beforeRound(controller.signal);
    const pending = monitor.beforeRound(controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(judgeSignal?.aborted).toBe(true);
    expect(monitor.stop).toBeUndefined();
  });

  it("does not stop on a stale verdict when the user steers during a check", async () => {
    let resolve!: (value: { verdict: "wrap_up"; reason: string; evidenceSteps: number[] }) => void;
    const monitor = new RunProgressMonitor({ query: "overview", checkpoints: [1], emit: vi.fn(), judge: async () => new Promise((done) => { resolve = done; }) });
    await monitor.beforeRound(signal());
    const checking = monitor.beforeRound(signal());
    await Promise.resolve();
    monitor.observe({ type: "user.steer", text: "Now inspect the security boundary in detail" });
    resolve({ verdict: "wrap_up", reason: "Overview done", evidenceSteps: [1] });
    expect(await checking).toBe("work");
    expect(monitor.stop).toBeUndefined();
  });
});

describe("progress judge transport", () => {
  const input: ProgressCheckInput = { query: "overview", steering: [], plan: "active", step: 50, recentSteps: [], actionLog: [{ step: 49, actions: ["read a"] }] };
  it("uses a fresh, tool-free request on the same route with bounded output", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(continuing) }, finish_reason: "stop" }] })));
    const judge = createProgressJudge({ baseUrl: "http://localhost/v1", routeId: "default", apiKey: "test", fetch: fetcher, chatTemplateKwargs: { enable_thinking: false } });
    expect(await judge(input, signal())).toEqual(continuing);
    const body = JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ model: "default", stream: false, max_tokens: 512, temperature: 0, chat_template_kwargs: { enable_thinking: false } });
    expect(body.tools).toBeUndefined();
    expect(body.messages).toHaveLength(2);
  });
  it.each([null, "not json", '{"verdict":"wrap_up","reason":"loop","evidenceSteps":[]}', '{"verdict":"wrap_up","reason":"loop","evidenceSteps":[900]}'])
    ("rejects unsupported verdict %s", (value) => { expect(() => parseProgressVerdict(value, input)).toThrow(); });
});
