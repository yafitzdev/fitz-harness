import { access } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { MANAGED_LINUX_SHELL, managedLinuxLaunchScript, captureManagedProcessLines, waitForManagedProcessSpawn, stopManagedProcess, type ManagedGuestProcess } from "@fitz/inference-core";
import { managedProcessOwnerId, recoverManagedRuntimes } from "@fitz/inference-core";
import { promisify } from "node:util";
import type {
  EngineAdapter,
  EngineInstanceHandle,
  InstanceInspection,
  PortAllocation,
  ReadyInfo,
  StopMode,
  StopReport,
} from "@fitz/inference-core";
import type {
  EngineStartupProgress,
  InferenceRequest,
  LaunchSpec,
  Recipe,
  ResourceEstimate,
  ValidationReport,
} from "@fitz/protocol";
import { OpenAICompatibleClient, OpenAICompatibleModelMismatchError } from "@fitz/adapter-openai-compatible";
import {
  readNInferConfiguration,
  validateNInferConfiguration,
  type NInferRecipeConfiguration,
} from "./config.js";

export interface NInferInstanceHandle extends EngineInstanceHandle {
  modelId: string;
  apiKey: string;
  process: ChildProcessWithoutNullStreams;
  logs: string[];
  readinessTimeoutMs: number;
  guestProcess?: ManagedGuestProcess;
}

export interface NInferAdapterOptions {
  processOwnerId?: string;
  fetch?: typeof globalThis.fetch;
  validatePaths?: boolean;
  pollIntervalMs?: number;
  stopTimeoutMs?: number;
  readinessTimeoutMs?: number;
  managedLinux?: { distribution: string; user?: string };
}

export interface NInferProcessLaunch {
  executable: string;
  args: string[];
  stdin?: string;
}

const execFileAsync = promisify(execFile);

export class NInferEngineAdapter implements EngineAdapter<NInferInstanceHandle> {
  readonly id = "ninfer";
  readonly #fetch: typeof globalThis.fetch;
  readonly #validatePaths: boolean;
  readonly #pollIntervalMs: number;
  readonly #stopTimeoutMs: number;
  readonly #readinessTimeoutMs: number;
  readonly #managedLinux: { distribution: string; user: string } | undefined;
  readonly #processOwnerId: string;

  constructor(options: NInferAdapterOptions = {}) {
    this.#processOwnerId = options.processOwnerId ?? managedProcessOwnerId();
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#validatePaths = options.validatePaths ?? true;
    this.#pollIntervalMs = options.pollIntervalMs ?? 250;
    this.#stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
    this.#readinessTimeoutMs = options.readinessTimeoutMs ?? 120_000;
    this.#managedLinux = options.managedLinux
      ? { distribution: options.managedLinux.distribution, user: options.managedLinux.user ?? "root" }
      : undefined;
  }

  async prepare(recipe: Recipe, signal: AbortSignal): Promise<void> {
    const config = readNInferConfiguration(recipe);
    if (!this.#managedLinux) {
      await access(config.executable);
      await access(config.artifact);
      return;
    }
    await execFileAsync("wsl.exe", [
      "-d", this.#managedLinux.distribution, "-u", this.#managedLinux.user, "--", "test", "-x", config.executable,
    ], { windowsHide: true, signal });
    await execFileAsync("wsl.exe", [
      "-d", this.#managedLinux.distribution, "-u", this.#managedLinux.user, "--", "test", "-r", config.artifact,
    ], { windowsHide: true, signal });
  }

  recoverLocalResources(): Promise<StopReport> {
    return recoverManagedRuntimes(this.#managedLinux ? [this.#managedLinux] : [], this.#processOwnerId);
  }

  async validateRecipe(recipe: Recipe): Promise<ValidationReport> {
    const issues = validateNInferConfiguration(recipe);
    if (issues.length === 0 && this.#validatePaths) {
      const config = readNInferConfiguration(recipe);
      for (const [code, path] of [
        ["missing_executable", config.executable],
        ["missing_artifact", config.artifact],
      ] as const) {
        try {
          await this.#assertReadable(path);
        } catch {
          issues.push({ level: "error", code, message: `Path is not readable: ${path}` });
        }
      }
    }
    return { valid: issues.every((issue) => issue.level !== "error"), issues };
  }

  async estimateResources(recipe: Recipe): Promise<ResourceEstimate> {
    const expected = readNInferConfiguration(recipe).expectedVramMiB;
    return expected === undefined ? {} : { vramMiB: expected };
  }

  async buildLaunchSpec(recipe: Recipe, allocation: PortAllocation): Promise<LaunchSpec> {
    const config = readNInferConfiguration(recipe);
    const args = [
      config.artifact,
      "--host",
      allocation.host,
      "--port",
      String(allocation.port),
      "--model-id",
      recipe.modelId,
      "--max-context",
      String(config.maxContext),
      ...(config.kvCapacity !== undefined ? ["--kv-capacity", String(config.kvCapacity)] : []),
      "--max-concurrency",
      String(config.maxConcurrency),
      "--max-pending-requests",
      String(config.maxPendingRequests),
      "--pending-timeout-ms",
      String(config.pendingTimeoutMs),
      "--kv-dtype",
      config.kvDtype,
      "--temperature",
      String(config.temperature),
      "--top-p",
      String(config.topP),
      "--top-k",
      String(config.topK),
    ];
    if (config.speculativeMode !== "none") {
      args.push("--spec", config.speculativeMode, "--draft-tokens", String(config.draftTokens));
    }
    if (config.lmHeadDraft) args.push("--lm-head-draft");
    if (config.vision) args.push("--vision");
    if (!config.thinking) args.push("--no-thinking");
    if (config.requestLogJsonl) args.push("--request-log-jsonl", config.requestLogJsonl);
    if (config.extraArgs) args.push(...config.extraArgs);
    return {
      executable: config.executable,
      args,
      env: {},
      internalHost: allocation.host,
      internalPort: allocation.port,
    };
  }

  async start(recipe: Recipe, spec: LaunchSpec, signal: AbortSignal): Promise<NInferInstanceHandle> {
    if (signal.aborted) throw abortError();
    const config = readNInferConfiguration(recipe);
    const apiKey = randomBytes(32).toString("base64url");
    const launch = buildNInferProcessLaunch(spec, apiKey, this.#managedLinux, this.#processOwnerId);
    const guestProcess: ManagedGuestProcess | undefined = this.#managedLinux ? { ...this.#managedLinux } : undefined;
    const child = spawn(launch.executable, launch.args, {
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      env: { ...process.env, ...spec.env },
      shell: false,
      windowsHide: true,
      stdio: "pipe",
    });
    if (launch.stdin) child.stdin.end(launch.stdin);
    const logs: string[] = [];
    captureManagedProcessLines(child.stdout, logs, "stdout");
    captureManagedProcessLines(child.stderr, logs, "stderr", guestProcess);
    await waitForManagedProcessSpawn(child);
    return {
      id: randomUUID(),
      recipeId: recipe.id,
      modelId: recipe.modelId,
      baseUrl: `http://${spec.internalHost}:${spec.internalPort}`,
      startedAt: new Date(),
      apiKey,
      process: child,
      logs,
      readinessTimeoutMs: config.readinessTimeoutMs ?? this.#readinessTimeoutMs,
      ...(guestProcess ? { guestProcess } : {}),
    };
  }

  async waitUntilReady(instance: NInferInstanceHandle, signal: AbortSignal): Promise<ReadyInfo> {
    const deadline = Date.now() + instance.readinessTimeoutMs;
    const client = new OpenAICompatibleClient({ fetch: this.#fetch, apiKey: instance.apiKey });
    while (Date.now() < deadline) {
      if (signal.aborted) throw abortError();
      if (hasExited(instance.process)) {
        const recentLogs = recentInstanceLogs(instance);
        throw new Error(
          `NInfer exited before becoming ready (code ${instance.process.exitCode ?? instance.process.signalCode})${recentLogs ? `. Recent logs: ${recentLogs}` : ""}`,
        );
      }
      const probe = new AbortController();
      const abortProbe = () => probe.abort(signal.reason);
      const probeTimeout = setTimeout(
        () => probe.abort(),
        Math.max(1, Math.min(2_000, deadline - Date.now())),
      );
      signal.addEventListener("abort", abortProbe, { once: true });
      try {
        const response = await this.#fetch(`${instance.baseUrl}/health`, {
          headers: authorization(instance.apiKey),
          signal: probe.signal,
        });
        if (response.ok) {
          await client.assertServesModel(instance.baseUrl, instance.modelId, probe.signal);
          return { modelId: instance.modelId, baseUrl: instance.baseUrl };
        }
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (error instanceof OpenAICompatibleModelMismatchError) throw error;
      } finally {
        clearTimeout(probeTimeout);
        signal.removeEventListener("abort", abortProbe);
      }
      if (Date.now() < deadline) {
        await delay(Math.min(this.#pollIntervalMs, deadline - Date.now()), signal);
      }
    }
    const recentLogs = recentInstanceLogs(instance);
    throw new Error(
      `Timed out waiting for NInfer at ${instance.baseUrl}${recentLogs ? `. Recent logs: ${recentLogs}` : ""}`,
    );
  }

  startupProgress(instance: NInferInstanceHandle): EngineStartupProgress | undefined {
    for (const line of [...instance.logs].reverse()) {
      if (/engine ready|warmup complete|listening on/.test(line)) return { phase: "ready", completed: 1, total: 1 };
      if (/host KV pinned|CUDA graphs ready/.test(line)) return { phase: "preparing_cuda_graphs", completed: 0, total: 0 };
      if (/pinning host KV/.test(line)) return { phase: "pinning_host_kv", completed: 0, total: 0 };
      if (/pinning host state|host state pinned/.test(line)) return { phase: "pinning_host_state", completed: 0, total: 0 };
      if (/weights ready/.test(line)) return { phase: "loading_weights", completed: 100, total: 100 };
      const match = /loading weights\s+([\d.]+)%/.exec(line);
      if (match) return { phase: "loading_weights", completed: Number(match[1]), total: 100 };
      if (/loading weights/.test(line)) return { phase: "loading_weights", completed: 0, total: 100 };
      if (/starting engine/.test(line)) return { phase: "opening_artifact", completed: 0, total: 0 };
    }
    return undefined;
  }

  async contextCapacity(instance: NInferInstanceHandle, recipe: Recipe): Promise<number | undefined> {
    const configured = readNInferConfiguration(recipe).kvCapacity;
    if (typeof configured === "number") return configured;
    try {
      const response = await this.#fetch(`${instance.baseUrl}/health`, { headers: authorization(instance.apiKey) });
      if (response.ok) {
        const reported = findContextCapacity(await response.json());
        if (reported !== undefined) return reported;
      }
    } catch { /* Older NInfer health payloads do not expose capacity. */ }
    return capacityFromLogs(instance.logs);
  }

  async *streamChat(
    instance: NInferInstanceHandle,
    request: InferenceRequest,
    signal: AbortSignal,
  ) {
    // NInfer speaks the same normalized OpenAI-compatible contract as remote
    // providers. Keep exactly one request builder and SSE decoder so reasoning,
    // tool calls, history, and future protocol fields cannot drift by engine.
    yield* new OpenAICompatibleClient({ fetch: this.#fetch, apiKey: instance.apiKey })
      .streamChat(instance.baseUrl, instance.modelId, request, signal);
  }

  async stop(instance: NInferInstanceHandle, mode: StopMode): Promise<StopReport> {
    return stopManagedProcess(instance, mode, this.#stopTimeoutMs);
  }

  async inspect(instance: NInferInstanceHandle): Promise<InstanceInspection> {
    if (hasExited(instance.process)) {
      return {
        healthy: false,
        modelId: instance.modelId,
        detail: `exited:${instance.process.exitCode ?? instance.process.signalCode}`,
      };
    }
    try {
      const response = await this.#fetch(`${instance.baseUrl}/health`, {
        headers: authorization(instance.apiKey),
        signal: AbortSignal.timeout(2_000),
      });
      return { healthy: response.ok, modelId: instance.modelId };
    } catch (error) {
      return { healthy: false, modelId: instance.modelId, detail: errorMessage(error) };
    }
  }

  async #assertReadable(path: string): Promise<void> {
    if (!this.#managedLinux) { await access(path); return; }
    await execFileAsync("wsl.exe", ["-d", this.#managedLinux.distribution, "-u", this.#managedLinux.user, "--", "test", "-r", path], { timeout: 10_000, windowsHide: true });
  }

}

function recentInstanceLogs(instance: Pick<NInferInstanceHandle, "logs" | "apiKey">): string {
  const tail = instance.logs.slice(-6);
  const diagnostic = instance.logs.findLast((line) =>
    /(?:\[error\]|\bfatal\b|\bunknown\b|\bunsupported\b|\bfailed\b|\bcannot\b|\bexception\b)/i.test(line)
  );
  const selected = diagnostic && !tail.includes(diagnostic)
    ? [diagnostic, ...tail.slice(-5)]
    : tail;
  return selected
    .map((line) => line.replaceAll(instance.apiKey, "[REDACTED]"))
    .join(" | ");
}

export function buildNInferProcessLaunch(spec: LaunchSpec, apiKey: string, managedLinux?: { distribution: string; user: string }, ownerId?: string): NInferProcessLaunch {
  const engineArgs = [...spec.args, "--api-key", apiKey];
  if (!managedLinux) return { executable: spec.executable, args: engineArgs };
  return {
    executable: "wsl.exe",
    args: ["-d", managedLinux.distribution, "-u", managedLinux.user, "--", ...MANAGED_LINUX_SHELL, spec.executable, ...engineArgs],
    stdin: managedLinuxLaunchScript(false, ownerId),
  };
}

export function buildCurrentNInferRecipe(
  id: string,
  modelId: string,
  artifact: string,
  draftTokens: number,
  executable: string,
  options: {
    maxContext?: number;
    kvCapacity?: number | "auto";
    maxConcurrency?: number;
    maxPendingRequests?: number;
    pendingTimeoutMs?: number;
    vision?: boolean;
    thinking?: boolean;
    kvDtype?: NInferRecipeConfiguration["kvDtype"];
    lmHeadDraft?: boolean;
    speculativeMode?: NInferRecipeConfiguration["speculativeMode"];
  } = {},
): Recipe {
  const maxContext = options.maxContext ?? 100_000;
  const maxConcurrency = options.maxConcurrency ?? 1;
  const vision = options.vision ?? false;
  const configuration: NInferRecipeConfiguration = {
    executable,
    artifact,
    maxContext,
    ...(options.kvCapacity !== undefined ? { kvCapacity: options.kvCapacity } : {}),
    maxConcurrency,
    maxPendingRequests: options.maxPendingRequests ?? 16,
    pendingTimeoutMs: options.pendingTimeoutMs ?? 30_000,
    kvDtype: options.kvDtype ?? "int8",
    speculativeMode: options.speculativeMode ?? "mtp",
    draftTokens,
    lmHeadDraft: options.lmHeadDraft ?? true,
    vision,
    thinking: options.thinking ?? false,
    temperature: 0.4,
    topP: 0.9,
    topK: 20,
    requestLogJsonl: "/var/log/ninfer/fitz-requests.jsonl",
  };
  return {
    id,
    playbookId: "ninfer-current-wsl",
    displayName: modelId,
    adapter: "ninfer",
    modelId,
    contextTokens: maxContext,
    capabilities: {
      chatCompletions: true,
      streaming: true,
      toolCalls: true,
      strictToolSchemas: false,
      responseFormat: false,
      minP: false,
      maxConcurrentGenerations: maxConcurrency,
      ...(vision ? { modalities: { input: ["text", "image"], output: [] } } : {}),
    },
    lifecycle: {
      loadPolicy: "onDemand",
      evictionPolicy: "idle-ttl",
      idleTtlSeconds: 60,
      minimumResidencySeconds: 30,
    },
    configuration: { ...configuration },
  };
}

function authorization(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` };
}

function findContextCapacity(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/^(?:kv_?capacity|kv_?cache_?(?:capacity|tokens)|shared_?context_?tokens)$/i.test(key)
      && Number.isSafeInteger(item) && Number(item) > 0) return Number(item);
    const nested = findContextCapacity(item);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function capacityFromLogs(logs: string[]): number | undefined {
  for (const line of [...logs].reverse()) {
    const match = /(?:kv[ _-]?(?:cache[ _-]?)?capacity|shared[ _-]?context|capacity\s*\|\s*KV)[^0-9]{0,32}([0-9][0-9,]*)\s*(?:tokens?)?/i.exec(line);
    if (!match) continue;
    const value = Number.parseInt(match[1]!.replaceAll(",", ""), 10);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, milliseconds);
    const aborted = () => {
      clearTimeout(timeout);
      reject(abortError());
    };
    signal.addEventListener("abort", aborted, { once: true });
  });
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function abortError(): Error {
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
