/** Read-only replay. Default: no inference. --judge explicitly enables model calls. */
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { RunProgressMonitor, createProgressJudge, type ProgressCheckInput } from "../packages/agent-pi/src/progress-check.js";

const { values } = parseArgs({ options: {
  session: { type: "string" }, database: { type: "string", default: "data/database/fitz.db" },
  judge: { type: "boolean", default: false }, "base-url": { type: "string", default: "http://127.0.0.1:8787/v1" },
  model: { type: "string", default: "default" }, "thinking-field": { type: "string" },
} });
if (!values.session) throw new Error("Usage: pnpm exec tsx scripts/replay-progress-check.ts --session <id> [--judge]");
const database = new DatabaseSync(values.database, { readOnly: true });
try {
  const entries = database.prepare("SELECT kind, role, content_json FROM transcript_entries WHERE session_id = ? ORDER BY sequence").all(values.session) as Array<{ kind: string; role: string; content_json: string }>;
  if (!entries.length) throw new Error("Session not found");
  const judge = values.judge ? createProgressJudge({ baseUrl: values["base-url"], routeId: values.model,
    apiKey: process.env.FITZ_AGENT_API_KEY ?? "fitz-local",
    ...(values["thinking-field"] ? { chatTemplateKwargs: { [values["thinking-field"]]: false } } : {}),
  }) : async (input: ProgressCheckInput) => {
    console.log(JSON.stringify({ checkpoint: input.step, detailedSteps: input.recentSteps.map((step) => step.step), actionLogSteps: input.actionLog.length, inputChars: JSON.stringify(input).length, mode: "dry-run" }));
    return { verdict: "continue" as const, reason: "Dry run: no model verdict requested.", evidenceSteps: [] };
  };
  let query = "";
  let runId: string | undefined;
  let requestId: string | undefined;
  let monitor: RunProgressMonitor | undefined;
  let plan: unknown;
  const signal = new AbortController().signal;
  for (const entry of entries) {
    const content = JSON.parse(entry.content_json);
    if (entry.kind === "message" && entry.role === "user") {
      query = content.text ?? "";
      if (content.runId) monitor?.observe({ type: "user.steer", text: query });
      continue;
    }
    if (!content.runId || !content.requestId || !["reasoning", "message", "tool-call", "tool-result"].includes(entry.kind)) continue;
    if (content.runId !== runId) {
      runId = content.runId; requestId = undefined; plan = undefined;
      monitor = new RunProgressMonitor({ query, judge, plan: () => plan, emit: (update) => {
        if (update.verdict !== "checking") console.log(JSON.stringify({ runId, ...update }));
      } });
    }
    if (requestId !== content.requestId) {
      requestId = content.requestId;
      if (await monitor!.beforeRound(signal) === "wrap_up") break;
    }
    if (entry.kind === "reasoning" || entry.kind === "message") monitor!.observe({ type: entry.kind === "reasoning" ? "reasoning.delta" : "assistant.delta", text: content.text ?? "" });
    if (entry.kind === "tool-call") monitor!.observe({ type: "tool.started", toolCallId: content.toolCallId, toolName: content.toolName, input: content.input });
    if (entry.kind === "tool-result") {
      monitor!.observe({ type: "tool.completed", toolCallId: content.toolCallId, toolName: content.toolName, result: content.result, isError: content.isError === true });
      if (content.toolName === "agent_plan") plan = content.result?.details?.plan ?? plan;
    }
  }
} finally { database.close(); }
