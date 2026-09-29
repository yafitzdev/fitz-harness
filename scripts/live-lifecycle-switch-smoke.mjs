import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { EngineAdapterRegistry, InferenceScheduler, LifecycleManager, RouteResolver, managedProcessOwnerId } from "../packages/inference-core/dist/index.js";
import { NInferEngineAdapter } from "../packages/adapter-ninfer/dist/index.js";
import { ComfyUIEngineAdapter } from "../packages/adapter-comfyui/dist/index.js";
import { resolveRuntimePaths } from "../apps/host/dist/runtime-paths.js";

if (process.env.FITZ_ALLOW_LIVE_SWITCH !== "1") throw new Error("Set FITZ_ALLOW_LIVE_SWITCH=1. Stop the Fitz host first. This test loads the configured text and image models, then evicts them.");
try { await fetch("http://127.0.0.1:8787/health", { signal: AbortSignal.timeout(1000) }); throw new Error("Stop the Fitz host before this exclusive test"); }
catch (error) { if (error.message === "Stop the Fitz host before this exclusive test") throw error; }
const paths = resolveRuntimePaths({ ...process.env, FITZ_DATA_ROOT: process.env.FITZ_DATA_ROOT ?? fileURLToPath(new URL("../data", import.meta.url)) });
const db = new DatabaseSync(paths.databasePath, { readOnly: true });
const textId = db.prepare("SELECT recipe_id FROM routes WHERE id = ?").get("default").recipe_id;
const imageId = db.prepare("SELECT recipe_id FROM routes WHERE id = ?").get("image").recipe_id;
const recipes = [textId, imageId].map((id) => JSON.parse(db.prepare("SELECT recipe_json FROM recipes WHERE id = ?").get(id).recipe_json));
db.close();
assert.equal(recipes[0].adapter, "ninfer");
assert.equal(recipes[1].adapter, "comfyui");
const processOwnerId = managedProcessOwnerId(paths.dataRoot);
const text = new NInferEngineAdapter({ managedLinux: { distribution: "wsl-inference" }, processOwnerId });
const image = new ComfyUIEngineAdapter({ linuxRuntimes: new Map([[recipes[1].configuration.runtimeId, { distribution: "wsl-inference" }]]), processOwnerId });
const lifecycle = new LifecycleManager({ adapters: new EngineAdapterRegistry([text, image]) });
const routes = new RouteResolver([
  { id: "default", displayName: "Default", recipeId: textId, enabled: true },
  { id: "image", displayName: "Image", recipeId: imageId, enabled: true, kind: "image" },
], recipes);
const scheduler = new InferenceScheduler(routes, lifecycle, undefined, { gpuConcurrency: 3 });
lifecycle.pin(recipes[0]);
const began = Date.now();
const timer = setInterval(() => {
  const s = lifecycle.snapshot();
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - began) / 1000), state: s.state, recipeId: s.recipeId, step: s.startupSteps?.find((step) => step.status === "running")?.label }));
}, 15000);
const checkpoint = (name) => console.log(JSON.stringify({ checkpoint: name, seconds: (Date.now() - began) / 1000, gpu: execFileSync("nvidia-smi", ["--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"], { encoding: "utf8", windowsHide: true }).trim() }));
async function media(params) {
  let result;
  for await (const event of scheduler.enqueueMedia("image", { modality: "image", params }, undefined, { jobId: randomUUID(), context: { priority: "committed" } }).events) {
    if (event.type === "completed") result = event.result;
  }
  assert.ok(result?.data?.length > 0, "Image generation did not return bytes");
  return result;
}
try {
  await scheduler.enqueueWarm("default", undefined, { priority: "foreground" }).result;
  checkpoint("text-ready");
  const output = await media({ operation: "generate", prompt: "A blue circle on a plain white background.", size: "256x256", steps: 1, guidance: 1, sampler: "euler", seed: 1 });
  checkpoint("text-evicted-image-generated");
  const imageOwner = lifecycle.snapshot().id;
  await media({ operation: "edit", prompt: "Make the circle red.", refs: [{ url: `data:${output.mimeType};base64,${Buffer.from(output.data).toString("base64")}`, modality: "image", role: "source" }], size: "256x256", steps: 1, guidance: 1, sampler: "euler", seed: 2 });
  assert.equal(lifecycle.snapshot().id, imageOwner, "Resident image model was reloaded");
  checkpoint("image-edit-reused-same-owner");
  const request = scheduler.enqueue("default", {
    messages: [{ role: "user", content: "Reply with OK." }], maxTokens: 128,
    chatTemplateKwargs: { enable_thinking: false },
  }, undefined, { priority: "foreground" });
  let answer = "";
  for await (const delta of request) answer += (delta.text ?? "") + (delta.reasoning ?? "");
  assert.ok(answer.length > 0);
  checkpoint("image-evicted-text-generated");
  const states = lifecycle.events.after(0).filter((event) => event.type === "instance.state.changed");
  const loaded = states.filter((event) => event.data.state === "LOADING").map((event) => event.data.recipeId);
  assert.deepEqual(loaded, [textId, imageId, textId]);
  console.log("PASS: exactly three loads, verified text → image → text switches, image edit reused its model");
} catch (error) {
  console.error(JSON.stringify({ error: String(error), state: lifecycle.snapshot(), diagnostics: lifecycle.diagnostics() }));
  throw error;
} finally {
  clearInterval(timer);
  await scheduler.shutdown();
  assert.equal(lifecycle.snapshot().state, "UNLOADED");
  checkpoint("all-test-models-evicted");
}
