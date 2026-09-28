import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { NInferEngineAdapter } from '../packages/adapter-ninfer/dist/index.js';
import { createNInferPlaybook } from '../apps/host/dist/ninfer-playbook.js';
import { NInferRuntimeManager } from '../apps/host/dist/ninfer-runtime.js';
import { resolveRuntimePaths } from '../apps/host/dist/runtime-paths.js';

if (process.env.FITZ_ALLOW_LIVE_NINFER !== '1') throw new Error('Set FITZ_ALLOW_LIVE_NINFER=1; this test loads Flash Next and evicts it afterward. Stop the Fitz host first.');
try {
  execFileSync('wsl.exe', ['-d', 'wsl-inference', '--exec', 'pgrep', '-x', 'ninfer-serve'], { windowsHide: true });
  throw new Error('An NInfer process is already running; refusing a second load.');
} catch (error) { if (error.status !== 1) throw error; }
const runtime = new NInferRuntimeManager({ paths: resolveRuntimePaths() });
const recipe = createNInferPlaybook(runtime.layout).recipes.find(recipe => recipe.playbookId === 'ninfer-ext');
assert.ok(recipe);
if (process.env.FITZ_LIVE_CONTEXT) {
  const context = Number(process.env.FITZ_LIVE_CONTEXT);
  assert.ok(Number.isSafeInteger(context) && context >= 2048 && context <= 262144);
  recipe.contextTokens = context;
  recipe.configuration.maxContext = context;
}
const adapter = new NInferEngineAdapter({ managedLinux: { distribution: runtime.layout.distribution }, pollIntervalMs: 1000, stopTimeoutMs: 15000 });
assert.deepEqual(await adapter.validateRecipe(recipe), { valid: true, issues: [] });
const server = createServer();
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const port = server.address().port;
await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
const launch = await adapter.buildLaunchSpec(recipe, { host: '127.0.0.1', port });
console.log(JSON.stringify({ event: 'launch', executable: launch.executable, args: launch.args }));
const controller = new AbortController();
const startedAt = Date.now();
const instance = await adapter.start(recipe, launch, controller.signal);
const progress = setInterval(() => {
  console.log(JSON.stringify({ event: 'loading', seconds: Math.round((Date.now() - startedAt) / 1000), logs: instance.logs.slice(-4).map(line => line.replaceAll(instance.apiKey, '[REDACTED]')) }));
}, 15000);
try {
  const ready = await adapter.waitUntilReady(instance, controller.signal);
  clearInterval(progress);
  console.log(JSON.stringify({ event: 'ready', seconds: (Date.now() - startedAt) / 1000, ready }));
  console.log(JSON.stringify({ event: 'capacity', tokens: await adapter.contextCapacity(instance, recipe) }));
  console.log(JSON.stringify({ event: 'startup-log', lines: instance.logs.map(line => line.replaceAll(instance.apiKey, '[REDACTED]')) }));
  let text = '';
  let usage;
  const generationStart = Date.now();
  for await (const delta of adapter.streamChat(instance, {
    id: 'flash-next-live-smoke', routeId: 'default',
    messages: [{ role: 'user', content: 'Reply with exactly FITZ_LIVE_OK.' }],
    maxTokens: 256, temperature: 0,
  }, controller.signal)) {
    text += delta.text ?? '';
    if (delta.promptTokens !== undefined) usage = { promptTokens: delta.promptTokens, completionTokens: delta.completionTokens };
  }
  assert.ok(text.includes('FITZ_LIVE_OK'), `Unexpected completion: ${text}`);
  assert.equal((await adapter.inspect(instance)).healthy, true);
  console.log(JSON.stringify({ event: 'generation-passed', text, usage, elapsedMs: Date.now() - generationStart }));
  if (process.env.FITZ_LIVE_LONG_PROMPT === '1') {
    let longText = '';
    let longUsage;
    const longStart = Date.now();
    for await (const delta of adapter.streamChat(instance, {
      id: 'flash-next-live-long-smoke', routeId: 'default',
      messages: [{ role: 'user', content: `Reference text:\n${'The quick brown fox jumps over the lazy dog. '.repeat(Number(process.env.FITZ_LIVE_PROMPT_REPEATS ?? 250))}\nIgnore the reference text and reply with exactly FITZ_LONG_OK.` }],
      maxTokens: 256, temperature: 0,
    }, controller.signal)) {
      longText += delta.text ?? '';
      if (delta.promptTokens !== undefined) longUsage = { promptTokens: delta.promptTokens, completionTokens: delta.completionTokens };
    }
    assert.ok(longText.includes('FITZ_LONG_OK'), `Unexpected long completion: ${longText}`);
    assert.equal((await adapter.inspect(instance)).healthy, true);
    console.log(JSON.stringify({ event: 'long-generation-passed', text: longText, usage: longUsage, elapsedMs: Date.now() - longStart }));
  }
} finally {
  clearInterval(progress);
  const stopped = await adapter.stop(instance, 'graceful');
  assert.equal(stopped.stopped, true, 'Test engine did not stop');
  console.log(JSON.stringify({ event: 'evicted' }));
}
