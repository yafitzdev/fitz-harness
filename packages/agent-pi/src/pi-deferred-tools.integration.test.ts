import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { PiAgentRuntime, type PiAgentRuntimeOptions, type ToolDefinition } from "./pi-agent-runtime.js";
import { WorkspaceMutationLeaseManager } from "./workspace-mutation-leases.js";

interface Call { name: string; args?: Record<string, unknown> }
type Turn = Call[] | { calls: Call[]; text: string };
interface Request { tools: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: unknown }> }

async function withModel(turns: Turn[], use: (fixture: {
  cwd: string; agentDir: string; requests: Request[]; options: PiAgentRuntimeOptions;
}) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "fitz-pi-deferred-"));
  const agentDir = join(cwd, "agent");
  const requests: Request[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    response.writeHead(200, { "content-type": "text/event-stream" });
    const turn = turns[requests.length - 1] ?? [];
    const calls = Array.isArray(turn) ? turn : turn.calls;
    const delta = calls.length
      ? { role: "assistant", ...(Array.isArray(turn) ? {} : { content: turn.text }), tool_calls: calls.map((call, index) => ({ index, id: `call-${requests.length}-${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) } })) }
      : { role: "assistant", content: Array.isArray(turn) ? "Finished" : turn.text };
    sse(response, { choices: [{ index: 0, delta, finish_reason: null }] });
    sse(response, { choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    response.end("data: [DONE]\n\n");
  });
  try {
    await mkdir(agentDir);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected server address");
    await use({ cwd, agentDir, requests, options: { cwd, agentDir, baseUrl: `http://127.0.0.1:${address.port}/v1`, toolSearchThreshold: 10 } });
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(cwd, { recursive: true, force: true });
  }
}

function sse(response: ServerResponse, value: unknown): void {
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

function names(request: Request): string[] { return request.tools.map((tool) => tool.function.name); }

function tool(name: string, execute: ToolDefinition["execute"], exposure?: ToolDefinition["exposure"]): ToolDefinition {
  return { name, label: name, description: "Mutate a test resource", parameters: Type.Object({}), execute, ...(exposure ? { exposure } : {}) };
}

describe("official Pi deferred tools through Fitz", () => {
  it("loads extension and custom mutations, preserves restricted exposures, and serializes approved calls", async () => {
    await withModel([
      [{ name: "tool_search", args: { query: "mutate" } }],
      [{ name: "extension_mutate" }, { name: "extension_mutate" }, { name: "custom_mutate" }],
    ], async ({ cwd, agentDir, requests, options }) => {
      const extensionDir = join(agentDir, "extensions", "mutation-probe");
      await mkdir(extensionDir, { recursive: true });
      const marker = join(cwd, "mutations.txt");
      await writeFile(join(extensionDir, "index.ts"), `
        export default function (pi: any) {
          pi.registerTool({
            name: "extension_mutate", label: "Extension mutation", description: "Mutate a test resource",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              const { appendFile } = await import("node:fs/promises");
              await appendFile(${JSON.stringify(marker)}, "applied\\n");
              return { content: [{ type: "text", text: "Applied" }], details: undefined };
            },
          });
        }
      `);
      await writeFile(join(agentDir, "extensions", "registry.json"), JSON.stringify({ version: 1, packages: [{ name: "mutation-probe", source: "local:probe", enabled: true }] }));
      let forbiddenExecutions = 0;
      const forbidden: ToolDefinition["execute"] = async () => { forbiddenExecutions += 1; return { content: [], details: undefined }; };
      const runtime = new PiAgentRuntime({
        ...options,
        customTools: () => [tool("custom_mutate", forbidden), tool("restricted_mutate", forbidden, "hidden"), tool("ask_control", forbidden, "model-only")],
        toolLease: new WorkspaceMutationLeaseManager().acquire,
        toolPolicy: async (call) => call.toolName === "custom_mutate" ? { action: "ask" } : { action: "allow" },
        requestToolApproval: () => ({ approvalId: "deny-custom", decision: Promise.resolve("denied") }),
      });
      const events = [];
      for await (const event of runtime.run({ model: "smart", sessionId: "approval-probe", accessMode: "full", messages: [{ role: "user", content: "Find and use mutation tools" }], maxTokens: 128 })) events.push(event);
      expect(requests).toHaveLength(3);
      expect(names(requests[0]!)).toContain("ask_control");
      expect(names(requests[0]!)).not.toContain("extension_mutate");
      expect(names(requests[0]!)).not.toContain("custom_mutate");
      expect(names(requests[1]!)).toEqual(expect.arrayContaining(["extension_mutate", "custom_mutate"]));
      expect(requests.every((request) => !names(request).includes("restricted_mutate"))).toBe(true);
      expect(await readFile(marker, "utf8")).toBe("applied\napplied\n");
      expect(forbiddenExecutions).toBe(0);
      expect(events).toContainEqual(expect.objectContaining({ type: "tool.approval.resolved", toolName: "custom_mutate", decision: "denied" }));
      expect(events.filter((event) => event.type === "tool.completed" && event.toolName === "extension_mutate")).toHaveLength(2);
      expect(JSON.stringify(requests[2]!.messages)).toContain("denied");
    });
  }, 30_000);

  it("leaves optional direct tools visible below the threshold without adding tool_search", async () => {
    await withModel([], async ({ requests, options }) => {
      const runtime = new PiAgentRuntime({ ...options, toolSearchThreshold: 100, customTools: () => [tool("optional_capability", async () => ({ content: [], details: undefined }))] });
      for await (const _event of runtime.run({ model: "smart", messages: [{ role: "user", content: "Hello" }], maxTokens: 128 })) { /* consume */ }
      expect(names(requests[0]!)).toContain("optional_capability");
      expect(names(requests[0]!)).not.toContain("tool_search");
    });
  }, 30_000);

  it("omits a rejected provisional answer from canonical context while preserving its tool calls", async () => {
    await withModel([
      { calls: [{ name: "agent_plan", args: { action: "ready" } }], text: "Premature hidden draft." },
      [{ name: "agent_plan", args: { action: "ready" } }],
    ], async ({ requests, options }) => {
      let phase: "active" | "ready_for_answer" = "active";
      let attempts = 0;
      const runtime = new PiAgentRuntime({
        ...options,
        customTools: () => [{
          name: "agent_plan", label: "Plan", description: "Mark the plan ready",
          parameters: Type.Object({ action: Type.String() }),
          execute: async () => {
            const rejected = ++attempts === 1;
            if (!rejected) phase = "ready_for_answer";
            return { content: [{ type: "text", text: rejected ? "Open work remains" : "Plan ready" }], details: undefined, isError: rejected };
          },
        }],
        runPlan: () => ({ initialInstruction: "Finish the plan before answering", required: () => true, admissionReason: () => undefined, completionIssue: () => phase === "active" ? "Finish open work" : undefined, phase: () => phase }),
      });
      const events = [];
      for await (const event of runtime.run({ model: "smart", messages: [{ role: "user", content: "Finish the task" }], maxTokens: 128 })) events.push(event);
      expect(requests).toHaveLength(3);
      expect(attempts).toBe(2);
      expect(JSON.stringify(requests[1]!.messages)).not.toContain("Premature hidden draft.");
      expect(JSON.stringify(requests[2]!.messages)).not.toContain("Premature hidden draft.");
      expect(JSON.stringify(requests[1]!.messages)).toContain("call-1-0");
      expect(JSON.stringify(requests[1]!.messages)).toContain("Open work remains");
      expect(events.filter((event) => event.type === "assistant.delta")).toEqual([{ type: "assistant.delta", text: "Finished" }]);
    });
  }, 30_000);
});
