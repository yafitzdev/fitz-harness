import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { FitzRuntimePaths } from "./runtime-paths.js";
import {
  managedLinuxRuntimeLayout,
  mergeManagedLinuxRuntimeComponent,
  type ManagedLinuxRuntimeManifest,
  type ManagedLinuxRuntimeLayout,
} from "./managed-linux-runtime.js";
import {
  NINFER_MODEL_PROFILES,
  ninferProfileExecutable,
  ninferProfileFileNames,
  ninferModelRoot,
} from "./ninfer-model-profiles.js";

const execFileAsync = promisify(execFile);

const KNOWN_MODELS = NINFER_MODEL_PROFILES.map((profile) => ({
  id: profile.registrationId,
  engineId: profile.engineId,
  fileNames: ninferProfileFileNames(profile),
  companionFileNames: profile.companionFileNames ?? [],
}));
const CUDA_CUDART_PATH = "/usr/local/cuda-13.1/targets/x86_64-linux/lib/libcudart.so.13";
const CUDA_KEYRING_URL = "https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64/cuda-keyring_1.1-1_all.deb";

export interface NInferRuntimeLayout extends ManagedLinuxRuntimeLayout {
  modelRoot: string;
  executable: string;
}

export interface NInferRuntimeModelStatus {
  id: string;
  fileName: string;
  sourcePresent: boolean;
  runtimePresent: boolean;
  sourceBytes?: number;
  runtimeBytes?: number;
}

export interface NInferRuntimeStatus {
  id: string;
  available: boolean;
  state: "unavailable" | "not-installed" | "working" | "ready" | "failed";
  stage: string;
  progress: number;
  detail: string;
  distribution: string;
  hostRoot: string;
  guestRoot: string;
  models: NInferRuntimeModelStatus[];
  operation?: "provision" | "migrate";
}

interface CommandResult { stdout: string; stderr: string }
type CommandRunner = (file: string, args: string[], options?: { timeout?: number }) => Promise<CommandResult>;

export interface NInferRuntimeManagerOptions {
  paths: FitzRuntimePaths;
  platform?: NodeJS.Platform;
  run?: CommandRunner;
}

export interface NInferRuntimeManifestModel {
  id: string;
  engineId?: string;
  fileName: string;
  bytes: number;
  sha256: string;
}

export interface NInferModelRegistration {
  schemaVersion: 1;
  id: string;
  engine: string;
  format: "ninfer";
  payload: {
    backend: "runtime-filesystem";
    runtimeId: string;
    path: string;
  };
  bytes: number;
  sha256: string;
}

export function createNInferModelRegistration(model: NInferRuntimeManifestModel, layout: NInferRuntimeLayout): NInferModelRegistration {
  const engineId = model.engineId ?? NINFER_MODEL_PROFILES.find((profile) => profile.registrationId === model.id)?.engineId ?? "ninfer";
  return {
    schemaVersion: 1,
    id: model.id,
    engine: engineId,
    format: "ninfer",
    payload: {
      backend: "runtime-filesystem",
      runtimeId: layout.id,
      path: `${ninferModelRoot(engineId, layout.guestRoot)}/${model.fileName}`,
    },
    bytes: model.bytes,
    sha256: model.sha256,
  };
}

/** Owns NInfer inside the shared inference distro. The distro's host-side VHDX
 * is application infrastructure; the canonical `.llm` registry is its guest
 * filesystem at `/llm`. */
export class NInferRuntimeManager {
  readonly layout: NInferRuntimeLayout;
  readonly #paths: FitzRuntimePaths;
  readonly #platform: NodeJS.Platform;
  readonly #run: CommandRunner;
  #operation: Promise<void> | undefined;
  #working: NInferRuntimeStatus | undefined;
  #failure: string | undefined;

  constructor(options: NInferRuntimeManagerOptions) {
    this.#paths = options.paths;
    this.#platform = options.platform ?? process.platform;
    this.#run = options.run ?? defaultCommandRunner;
    const shared = managedLinuxRuntimeLayout(options.paths);
    const hostRoot = shared.hostRoot;
    assertInside(options.paths.runtimeRoot, hostRoot);
    this.layout = {
      ...shared,
      modelRoot: `${shared.modelRoot}/ninfer`,
      executable: `${shared.engineRoot}/ninfer/build/apps/ninfer-serve`,
    };
  }

  async status(): Promise<NInferRuntimeStatus> {
    if (this.#working) return this.#working;
    if (this.#platform !== "win32") return this.#base("unavailable", "unsupported", 0, "The managed NInfer runtime is available on Windows with WSL 2.", []);
    const installed = await this.#distributionInstalled();
    const models = installed ? await this.#modelStatus() : await this.#sourceModelStatus();
    if (this.#failure) return this.#base("failed", "failed", 0, this.#failure, models);
    if (!installed) return this.#base("not-installed", "not-installed", 0, "Set up the canonical inference runtime.", models);
    const dependenciesReady = await this.#guestTest("-r", CUDA_CUDART_PATH);
    const installedModels = models.filter((model) => model.sourcePresent || model.runtimePresent);
    const installedModelIds = new Set(installedModels.map((model) => model.id));
    const requiredEngines = new Set(NINFER_MODEL_PROFILES
      .filter((profile) => installedModelIds.has(profile.registrationId))
      .map((profile) => ninferProfileExecutable(profile, this.layout.engineRoot)));
    const enginesReady = (await Promise.all([...requiredEngines].map((path) => this.#guestTest("-x", path))))
      .every(Boolean);
    const complete = enginesReady && dependenciesReady && installedModels.length > 0 && installedModels.every((model) => model.runtimePresent);
    return this.#base(complete ? "ready" : "not-installed", complete ? "ready" : "migration-needed", complete ? 100 : 25, complete ? "Ready." : "The NInfer engine or its registered models are incomplete.", models);
  }

  startProvisioning(moveModels = true): NInferRuntimeStatus {
    if (this.#platform !== "win32") throw new Error("Managed NInfer provisioning requires Windows with WSL 2");
    if (this.#operation) throw new Error("An NInfer runtime operation is already in progress");
    this.#failure = undefined;
    this.#working = this.#base("working", "starting", 1, "Preparing the managed Linux runtime…", [], "provision");
    this.#operation = this.#provision(moveModels)
      .catch((error) => { this.#failure = errorMessage(error); })
      .finally(() => { this.#operation = undefined; this.#working = undefined; });
    return this.#working;
  }

  async waitForIdle(): Promise<void> { await this.#operation; }

  async #provision(_moveModels: boolean): Promise<void> {
    await mkdir(this.#paths.runtimeRoot, { recursive: true });
    if (!await this.#distributionInstalled()) {
      this.#setWorking("installing-wsl", 5, `Installing the shared Linux runtime into Fitz application storage…`);
      await this.#run("wsl.exe", ["--install", "Ubuntu-24.04", "--name", this.layout.distribution, "--location", this.layout.hostRoot, "--no-launch", "--web-download"], { timeout: 20 * 60_000 });
    }
    this.#setWorking("installing-dependencies", 15, "Installing the NInfer runtime libraries…");
    await this.#installRuntimeDependencies();
    await this.#guestShell(`install -d -m 0755 ${shellQuote(this.layout.modelRoot)} ${shellQuote(dirname(this.layout.executable))} ${shellQuote(`${this.layout.guestRoot}/logs`)}`, 30_000);

    const installedModels: NInferRuntimeManifestModel[] = [];
    const candidates = [] as Array<{
      id: string;
      engineId: string;
      fileName: string;
      files: Array<{ fileName: string; bytes: number }>;
      bytes: number;
    }>;
    for (const known of KNOWN_MODELS) {
      const modelRoot = ninferModelRoot(known.engineId, this.layout.guestRoot);
      for (const fileName of known.fileNames) {
        const runtimeBytes = await this.#guestSize(`${modelRoot}/${fileName}`);
        if (runtimeBytes === undefined) continue;
        const files = [{ fileName, bytes: runtimeBytes }];
        if (fileName === known.fileNames[0]) {
          for (const companionFileName of known.companionFileNames) {
            const companionBytes = await this.#guestSize(`${modelRoot}/${companionFileName}`);
            if (companionBytes === undefined) {
              files.length = 0;
              break;
            }
            files.push({ fileName: companionFileName, bytes: companionBytes });
          }
        }
        if (!files.length) continue;
        candidates.push({
          id: known.id,
          engineId: known.engineId,
          fileName,
          files,
          bytes: files.reduce((sum, file) => sum + file.bytes, 0),
        });
        break;
      }
    }
    if (!candidates.length) throw new Error(`No NInfer model artifacts were found in ${this.layout.modelRoot}`);
    const requiredEnginePaths = [...new Set(candidates.map((candidate) =>
      `${this.layout.engineRoot}/${candidate.engineId}/build/apps/ninfer-serve`
    ))];
    for (const executable of requiredEnginePaths) {
      if (!await this.#guestTest("-x", executable)) {
        throw new Error(`NInfer executable was not found at ${executable}`);
      }
    }
    for (const candidate of candidates) {
      const destinations = candidate.files.map((file) => `${ninferModelRoot(candidate.engineId, this.layout.guestRoot)}/${file.fileName}`);
      for (const [index, destination] of destinations.entries()) {
        const expectedBytes = candidate.files[index]!.bytes;
        const copiedBytes = await this.#guestSize(destination);
        if (copiedBytes !== expectedBytes) throw new Error(`Verification failed for ${candidate.files[index]!.fileName}: expected ${expectedBytes} bytes, found ${copiedBytes}`);
      }
      this.#setWorking("verifying-models", 90, `Verifying ${candidate.fileName}…`);
      const hashCommand = destinations.length === 1
        ? `sha256sum ${shellQuote(destinations[0]!)} | cut -d ' ' -f 1`
        : `sha256sum ${destinations.map(shellQuote).join(" ")} | sha256sum | cut -d ' ' -f 1`;
      const runtimeHash = (await this.#guestShell(hashCommand, 60 * 60_000)).stdout.trim();
      if (!runtimeHash) throw new Error(`Checksum verification failed for ${candidate.fileName}`);
      installedModels.push({ id: candidate.id, engineId: candidate.engineId, fileName: candidate.fileName, bytes: candidate.bytes, sha256: runtimeHash });
    }
    const manifestPath = join(this.#paths.llmRoot, "manifest.json");
    const existingManifest = await readRuntimeManifest(manifestPath);
    let manifest = existingManifest;
    for (const engineId of new Set(installedModels.map((model) => model.engineId!))) {
      manifest = mergeManagedLinuxRuntimeComponent(this.layout, engineId, {
        enginePath: `${this.layout.engineRoot}/${engineId}/build/apps/ninfer-serve`,
        modelRoot: ninferModelRoot(engineId, this.layout.guestRoot),
        models: installedModels.filter((model) => model.engineId === engineId),
      }, manifest);
    }
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await Promise.all(installedModels.map(async (model) => {
      const registrationRoot = resolve(join(this.#paths.modelRoot, model.engineId!));
      assertInside(this.#paths.modelRoot, registrationRoot);
      await mkdir(registrationRoot, { recursive: true });
      const registrationPath = resolve(join(registrationRoot, `${model.id}.json`));
      assertInside(registrationRoot, registrationPath);
      await writeFile(registrationPath, `${JSON.stringify(createNInferModelRegistration(model, this.layout), null, 2)}\n`, "utf8");
    }));
    this.#setWorking("ready", 100, "Ready.");
  }

  async #installRuntimeDependencies(): Promise<void> {
    await this.#guestShell([
      "set -eu",
      "export DEBIAN_FRONTEND=noninteractive",
      "apt-get update",
      "apt-get install -y --no-install-recommends bubblewrap ca-certificates curl ffmpeg libcurl4 ocl-icd-libopencl1",
      "cuda_keyring=$(mktemp)",
      "trap 'rm -f \"$cuda_keyring\"' EXIT",
      `curl -fsSL ${shellQuote(CUDA_KEYRING_URL)} -o "$cuda_keyring"`,
      "dpkg -i \"$cuda_keyring\"",
      "apt-get update",
      "apt-get install -y --no-install-recommends cuda-cudart-13-1",
      "rm -rf /var/lib/apt/lists/*",
      `test -r ${shellQuote(CUDA_CUDART_PATH)}`,
    ].join("\n"), 20 * 60_000);
  }

  async #modelStatus(): Promise<NInferRuntimeModelStatus[]> {
    const values: NInferRuntimeModelStatus[] = [];
    for (const known of KNOWN_MODELS) {
      const modelRoot = ninferModelRoot(known.engineId, this.layout.guestRoot);
      let found: { fileName: string; runtimeBytes: number } | undefined;
      for (const fileName of known.fileNames) {
        const runtimeBytes = await this.#guestSize(`${modelRoot}/${fileName}`);
        if (runtimeBytes === undefined) continue;
        let totalBytes = runtimeBytes;
        let complete = true;
        if (fileName === known.fileNames[0]) {
          for (const companionFileName of known.companionFileNames) {
            const companionBytes = await this.#guestSize(`${modelRoot}/${companionFileName}`);
            if (companionBytes === undefined) {
              complete = false;
              break;
            }
            totalBytes += companionBytes;
          }
        }
        if (complete) { found = { fileName, runtimeBytes: totalBytes }; break; }
      }
      values.push({ id: known.id, fileName: found?.fileName ?? known.fileNames[0]!, sourcePresent: false, runtimePresent: Boolean(found), ...(found ? { runtimeBytes: found.runtimeBytes } : {}) });
    }
    return values;
  }

  async #sourceModelStatus(): Promise<NInferRuntimeModelStatus[]> {
    return KNOWN_MODELS.map((known) => ({ id: known.id, fileName: known.fileNames[0]!, sourcePresent: false, runtimePresent: false }));
  }

  async #distributionInstalled(): Promise<boolean> {
    try {
      const result = await this.#run("wsl.exe", ["--list", "--quiet"], { timeout: 15_000 });
      return result.stdout.replaceAll("\0", "").split(/\r?\n/).map((value) => value.trim()).includes(this.layout.distribution);
    } catch { return false; }
  }

  async #guestTest(flag: "-x" | "-f" | "-r", path: string): Promise<boolean> {
    try { await this.#run("wsl.exe", ["-d", this.layout.distribution, "-u", "root", "--", "test", flag, path], { timeout: 15_000 }); return true; }
    catch { return false; }
  }

  async #guestSize(path: string): Promise<number | undefined> {
    try {
      const result = await this.#run("wsl.exe", ["-d", this.layout.distribution, "-u", "root", "--", "stat", "-c", "%s", path], { timeout: 15_000 });
      const value = Number.parseInt(result.stdout.trim(), 10);
      return Number.isFinite(value) ? value : undefined;
    } catch { return undefined; }
  }

  #guestShell(command: string, timeout: number): Promise<CommandResult> {
    return this.#run("wsl.exe", ["-d", this.layout.distribution, "-u", "root", "--", "sh", "-c", command], { timeout });
  }

  #setWorking(stage: string, progress: number, detail: string): void {
    this.#working = this.#base("working", stage, progress, detail, this.#working?.models ?? [], this.#working?.operation ?? "provision");
  }

  #base(state: NInferRuntimeStatus["state"], stage: string, progress: number, detail: string, models: NInferRuntimeModelStatus[], operation?: NInferRuntimeStatus["operation"]): NInferRuntimeStatus {
    return { id: this.layout.id, available: this.#platform === "win32", state, stage, progress, detail, distribution: this.layout.distribution, hostRoot: this.layout.hostRoot, guestRoot: this.layout.guestRoot, models, ...(operation ? { operation } : {}) };
  }
}

async function defaultCommandRunner(file: string, args: string[], options: { timeout?: number } = {}): Promise<CommandResult> {
  const result = await execFileAsync(file, args, { windowsHide: true, timeout: options.timeout ?? 120_000, maxBuffer: 16 * 1024 * 1024 });
  return { stdout: String(result.stdout), stderr: String(result.stderr) };
}

function assertInside(parent: string, target: string): void {
  const rel = relative(resolve(parent), resolve(target));
  if (rel.startsWith("..") || resolve(parent) === resolve(target)) throw new Error(`Path escapes managed runtime root: ${target}`);
}

function shellQuote(value: string): string { return `'${value.replaceAll("'", `'\\''`)}'`; }
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

async function readRuntimeManifest(path: string): Promise<ManagedLinuxRuntimeManifest | undefined> {
  if (!existsSync(path)) return undefined;
  const value = JSON.parse(await readFile(path, "utf8")) as ManagedLinuxRuntimeManifest;
  if (!value || value.schemaVersion !== 2 || typeof value.components !== "object" || value.components === null) {
    throw new Error(`Invalid managed Linux runtime manifest: ${path}`);
  }
  return value;
}
