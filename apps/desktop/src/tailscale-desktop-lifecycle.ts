import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const SERVICE_NAME = "Tailscale";
const TRAY_PROCESS = "tailscale-ipn.exe";
const STOPPED = 1;
const START_PENDING = 2;
const STOP_PENDING = 3;
const RUNNING = 4;

export type TailscaleCommandRunner = (file: string, args: readonly string[]) => Promise<string>;

export interface TailscaleDesktopLifecycleOptions {
  platform?: NodeJS.Platform;
  programFiles?: string;
  exists?: (path: string) => boolean;
  run?: TailscaleCommandRunner;
  launchTray?: (path: string) => void;
  wait?: (milliseconds: number) => Promise<void>;
}

/** Owns Tailscale for exactly the lifetime of Fitz Desktop on Windows. */
export class TailscaleDesktopLifecycle {
  readonly #platform: NodeJS.Platform;
  readonly #programFiles: string | undefined;
  readonly #exists: (path: string) => boolean;
  readonly #run: TailscaleCommandRunner;
  readonly #launchTray: (path: string) => void;
  readonly #wait: (milliseconds: number) => Promise<void>;
  #managed = false;

  constructor(options: TailscaleDesktopLifecycleOptions = {}) {
    this.#platform = options.platform ?? process.platform;
    this.#programFiles = options.programFiles ?? process.env.ProgramFiles;
    this.#exists = options.exists ?? existsSync;
    this.#run = options.run ?? runCommand;
    this.#launchTray = options.launchTray ?? launchDetached;
    this.#wait = options.wait ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  async start(): Promise<void> {
    if (this.#platform !== "win32") return;
    let state = await this.#serviceState();
    if (state === STOP_PENDING) {
      await this.#waitForService(STOPPED);
      state = STOPPED;
    }
    if (state === STOPPED) {
      await this.#run("sc.exe", ["start", SERVICE_NAME]);
      state = START_PENDING;
    }
    if (state === START_PENDING) await this.#waitForService(RUNNING);
    else if (state !== RUNNING) throw new Error(`Tailscale entered an unsupported Windows service state (${state})`);

    // Once Fitz has adopted the running service, it also owns stopping it even
    // if Windows happened to start it just before the desktop opened.
    this.#managed = true;
    if (!await this.#trayRunning()) {
      const tray = this.#trayPath();
      if (!tray) throw new Error("The Tailscale tray application is not installed");
      this.#launchTray(tray);
    }
    await this.#run(this.#cliPath(), ["up", "--timeout=10s"]);
  }

  async stop(): Promise<void> {
    if (this.#platform !== "win32" || !this.#managed) return;
    try {
      let disconnectError: unknown;
      try { await this.#run(this.#cliPath(), ["down"]); }
      catch (error) { disconnectError = error; }

      let trayError: unknown;
      try { await this.#stopTray(); }
      catch (error) { trayError = error; }

      let serviceError: unknown;
      try {
        let state = await this.#serviceState();
        if (state === START_PENDING) {
          await this.#waitForService(RUNNING);
          state = RUNNING;
        }
        if (state === RUNNING) {
          await this.#run("sc.exe", ["stop", SERVICE_NAME]);
          state = STOP_PENDING;
        }
        if (state === STOP_PENDING) await this.#waitForService(STOPPED);
        else if (state !== STOPPED) throw new Error(`Tailscale entered an unsupported Windows service state (${state})`);
      } catch (error) { serviceError = error; }

      // `tailscale down` is the non-elevated shutdown path. Stopping the
      // Windows service as well is preferred, but standard Windows service
      // permissions may reject it even though Tailscale is fully disconnected.
      if (disconnectError && serviceError) throw new AggregateError([disconnectError, serviceError], "Tailscale could not be disconnected or stopped");
      if (trayError) throw trayError;
    } finally {
      this.#managed = false;
    }
  }

  async #serviceState(): Promise<number> {
    let output: string;
    try { output = await this.#run("sc.exe", ["query", SERVICE_NAME]); }
    catch (error) { throw new Error("The Tailscale Windows service is unavailable", { cause: error }); }
    const state = /STATE\s*:\s*(\d+)/i.exec(output)?.[1];
    if (!state) throw new Error("Windows returned an invalid Tailscale service status");
    return Number.parseInt(state, 10);
  }

  async #waitForService(expected: number): Promise<void> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await this.#serviceState() === expected) return;
      await this.#wait(250);
    }
    throw new Error(expected === RUNNING ? "Tailscale did not start in time" : "Tailscale did not stop in time");
  }

  async #trayRunning(): Promise<boolean> {
    try {
      const output = await this.#run("tasklist.exe", ["/FI", `IMAGENAME eq ${TRAY_PROCESS}`, "/FO", "CSV", "/NH"]);
      return output.toLowerCase().includes(TRAY_PROCESS);
    } catch { return false; }
  }

  async #stopTray(): Promise<void> {
    if (!await this.#trayRunning()) return;
    await this.#run("taskkill.exe", ["/F", "/IM", TRAY_PROCESS, "/T"]);
    if (await this.#trayRunning()) throw new Error("The Tailscale tray application did not close");
  }

  #trayPath(): string | undefined {
    if (!this.#programFiles) return undefined;
    const path = join(this.#programFiles, "Tailscale", TRAY_PROCESS);
    return this.#exists(path) ? path : undefined;
  }

  #cliPath(): string {
    if (!this.#programFiles) return "tailscale.exe";
    const path = join(this.#programFiles, "Tailscale", "tailscale.exe");
    return this.#exists(path) ? path : "tailscale.exe";
  }
}

function runCommand(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { encoding: "utf8", timeout: 15_000, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function launchDetached(path: string): void {
  const child = spawn(path, [], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}
