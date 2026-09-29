import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { PiAgentRuntime } from "./pi-agent-runtime.js";

function stream(response: ServerResponse, delta: unknown, finish = "stop") {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\n`);
  response.end("data: [DONE]\n\n");
}

describe("progress guard with the real Pi loop", () => {
  it.each(["wrap", "continue", "invalid", "summary-tool", "summary-error", "summary-timeout", "summary-partial"])("enforces %s end to end without GPU inference", async (mode) => {
    const cwd = await mkdtemp(join(tmpdir(), "fitz-progress-"));
    const bodies: any[] = [];
    const headers: Record<string, unknown>[] = [];
    let workRequests = 0;
    let executions = 0;
    let finalRequests = 0;
    const server = createServer(async (request, response) => {
      let source = ""; for await (const chunk of request) source += chunk;
      const body = JSON.parse(source); bodies.push(body); headers.push(request.headers);
      if (body.stream === false) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ message: { content: mode === "invalid" ? "not json" : JSON.stringify({
          verdict: mode === "continue" ? "continue" : "wrap_up", reason: "Repeated exploration is not advancing the request.", evidenceSteps: [1, 2],
        }) }, finish_reason: "stop" }] }));
        return;
      }
      if (body.tool_choice === "none") {
        finalRequests++;
        if (mode === "summary-timeout") return;
        if (mode === "summary-partial") {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Incomplete draft" }, finish_reason: null }] })}\n\n`);
          return;
        }
        if (mode === "summary-error") { response.writeHead(400); response.end("summary unavailable"); return; }
        if (mode !== "summary-tool") { stream(response, { role: "assistant", content: "Findings gathered; implementation remains unfinished." }); return; }
      } else workRequests++;
      stream(response, { role: "assistant", tool_calls: [{ index: 0, id: `tool-${bodies.length}`, type: "function", function: { name: "probe", arguments: "{}" } }] }, "tool_calls");
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); if (!address || typeof address === "string") throw new Error("No server address");
    try {
      const runtime = new PiAgentRuntime({ cwd, agentDir: cwd, baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "test", tools: ["probe"],
        forwardWorkContext: true, reasoningControls: { enabled: "enable_thinking" },
        progressLimits: { checkpoints: [2, 3], maxSteps: 4, ...(["summary-timeout", "summary-partial"].includes(mode) ? { wrapUpTimeoutMs: 100 } : {}) },
        customTools: () => [{ name: "probe", label: "probe", description: "Test probe", parameters: Type.Object({}),
          execute: async () => { executions++; return { content: [{ type: "text", text: "Unchanged finding" }], details: {} }; } }],
        // An unfinished plan must not suppress the limited final answer or be marked complete.
        runPlan: () => ({ initialInstruction: "PLAN", phase: () => "active", completionIssue: () => "Still incomplete", admissionReason: () => undefined, snapshot: () => ({ status: "active" }) }),
      });
      const events = [];
      for await (const event of runtime.run({ model: "default", messages: [{ role: "user", content: "get familiar" }], maxTokens: 4_096 }, undefined, { runId: "run", ownerUserId: "owner", intentReservationId: "first-only" })) events.push(event);
      const shouldHitCap = mode === "continue" || mode === "invalid";
      expect(workRequests).toBe(shouldHitCap ? 4 : 2);
      expect(executions).toBe(workRequests);
      expect(finalRequests).toBe(1);
      expect(events).toContainEqual(expect.objectContaining({ type: "run.progress", update: expect.objectContaining({ verdict: "wrap_up", source: shouldHitCap ? "step_limit" : "judge" }) }));
      const finalBody = bodies.find((body) => body.tool_choice === "none");
      expect(finalBody.tools).toBeUndefined();
      expect(finalBody.max_tokens).toBe(2_048);
      expect(finalBody.chat_template_kwargs).toEqual({ enable_thinking: false });
      expect(finalBody.messages[0].content).toContain("Do not claim the task or plan was completed");
      const checkerIndex = bodies.findIndex((body) => body.stream === false);
      expect(headers[checkerIndex]?.["x-fitz-run-id"]).toBe("run");
      expect(headers[checkerIndex]?.["x-fitz-intent-reservation-id"]).toBeUndefined();
      expect(bodies[checkerIndex].model).toBe("default");
      const answer = events.filter((event) => event.type === "assistant.delta").map((event) => event.text).join("");
      expect(answer).toContain(mode.startsWith("summary-") ? "unfinished work has not been marked complete" : "implementation remains unfinished");
      expect(answer).not.toContain("Incomplete draft");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
