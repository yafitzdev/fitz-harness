import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import type { StopMode, StopReport } from "./adapter.js";

const execFileAsync = promisify(execFile);

/** Owned OS resources, independent of the engine/model running inside them. */
export interface ManagedGuestProcess {
  distribution: string;
  user?: string;
  pid?: number;
  startTime?: string;
  /** Explicit wrapper rejection before it acquired ownership or ran a model. */
  launchRejected?: boolean;
  /** Override only for isolated supervisor smoke tests. */
  lockPath?: string;
}

export function managedProcessOwnerId(scope = process.env.FITZ_DATA_ROOT ?? process.cwd()): string {
  return createHash("sha256").update(resolve(scope)).digest("hex").slice(0, 24);
}

export const MANAGED_LINUX_SHELL = ["setsid", "--wait", "sh", "-s", "--"];

/** The lock survives exec and prevents a second Fitz engine after a host crash.
 * The identity receipt is emitted BEFORE the model command can run. */
export function managedLinuxLaunchScript(changeDirectory = false, ownerId = managedProcessOwnerId()): string {
  if (!/^[a-zA-Z0-9-]+$/.test(ownerId)) throw new Error("Invalid process ownership scope");
  return [
    "set -eu",
    'if [ ! -e /tmp/fitz-model-owner.lock ]; then (set -C; umask 000; : > /tmp/fitz-model-owner.lock) 2>/dev/null || true; fi',
    // flock can acquire an exclusive lock on a read descriptor. Different
    // registered runtime users must not need write access to the same inode.
    "exec 9</tmp/fitz-model-owner.lock",
    'flock -n 9 || { echo "__FITZ_LAUNCH_REJECTED" >&2; echo "Another Fitz model process still owns this runtime; eviction is incomplete" >&2; exit 73; }',
    ...(changeDirectory ? ['cd "$1"', "shift"] : []),
    'fitz_start=$(awk \'{print $22}\' /proc/$$/stat)',
    `fitz_receipt=/tmp/fitz-model-owner-${ownerId}-$(id -u).pid`,
    'umask 077',
    // Atomic, durable ownership is published before the model command runs.
    'printf "%s:%s\\n" "$$" "$fitz_start" > "$fitz_receipt.tmp"',
    'mv -f -- "$fitz_receipt.tmp" "$fitz_receipt"',
    'printf "__FITZ_GUEST_PROCESS=%s:%s\\n" "$$" "$fitz_start" >&2',
    'exec "$@"',
    "",
  ].join("\n");
}

/** Only the singleton host for this data directory may call recovery. Process
 * names/engine names are never used as ownership evidence. */
export async function recoverManagedRuntime(target: { distribution: string }, ownerId = managedProcessOwnerId()): Promise<StopReport> {
  if (!/^[a-zA-Z0-9-]+$/.test(ownerId)) throw new Error("Invalid process ownership scope");
  try {
    const running = await execFileAsync("wsl.exe", ["--list", "--running", "--quiet"], { windowsHide: true, timeout: 10_000 });
    if (!running.stdout.replaceAll("\0", "").split(/\r?\n/).some((line) => line.trim() === target.distribution)) return { stopped: true };
    const { stdout } = await execFileAsync("wsl.exe", ["-d", target.distribution, "-u", "root", "--exec", "python3", "-c", GUEST_RECOVER, ownerId], { windowsHide: true, timeout: 25_000, maxBuffer: 64 * 1024 });
    if (stdout.trim() !== "stopped") return { stopped: false, detail: "Previous host's process group still owns resources" };
    return { stopped: true };
  } catch (error) {
    return { stopped: false, detail: `Previous host process recovery failed (${String((error as { code?: unknown }).code ?? "unknown")})` };
  }
}

export async function recoverManagedRuntimes(targets: Iterable<{ distribution: string }>, ownerId: string): Promise<StopReport> {
  for (const distribution of new Set([...targets].map((target) => target.distribution))) {
    const report = await recoverManagedRuntime({ distribution }, ownerId);
    if (!report.stopped) return report;
  }
  return { stopped: true };
}

/** Keep partial pipe chunks until a complete line, including the OS identity. */
export function captureManagedProcessLines(stream: Readable, logs: string[], source: string, guest?: ManagedGuestProcess): void {
  stream.setEncoding("utf8");
  let pending = "";
  const append = (line: string) => {
    if (!line) return;
    const receipt = /^__FITZ_GUEST_PROCESS=(\d+):(\d+)$/.exec(line);
    if (receipt && guest) { guest.pid = Number(receipt[1]); guest.startTime = receipt[2]!; }
    if (line === "__FITZ_LAUNCH_REJECTED" && guest) guest.launchRejected = true;
    logs.push(`${source}: ${line}`);
    if (logs.length > 500) logs.shift();
  };
  stream.on("data", (chunk: string) => {
    const lines = (pending + chunk).split(/\r\n|[\r\n]/);
    pending = lines.pop() ?? "";
    for (const line of lines) append(line);
  });
  stream.on("end", () => { append(pending); pending = ""; });
}

/** Once spawned, return ownership even if cancellation arrived concurrently.
 * Lifecycle then owns cleanup; rejecting after spawn would lose that handle. */
export async function waitForManagedProcessSpawn(child: ChildProcessWithoutNullStreams): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const spawned = () => { child.off("error", failed); resolve(); };
    const failed = (error: Error) => { child.off("spawn", spawned); reject(error); };
    child.once("spawn", spawned);
    child.once("error", failed);
  });
}

/** A receipt is proof about the owned process GROUP, never the WSL launcher.
 * Probe/permission failures fail closed and leave the lifecycle owner intact. */
export async function stopManagedProcess(
  owner: { process: ChildProcessWithoutNullStreams; guestProcess?: ManagedGuestProcess },
  mode: StopMode,
  timeoutMs: number,
): Promise<StopReport> {
  const child = owner.process;
  const guest = owner.guestProcess;
  try {
    if (guest) {
      const deadline = Date.now() + timeoutMs;
      while (!guest.pid || !guest.startTime) {
        // A lost bridge can also lose its receipt. Closed stderr alone proves
        // nothing; only the wrapper's explicit pre-exec rejection is safe.
        if (exited(child) && guest.launchRejected) return { stopped: true };
        if (Date.now() >= deadline) return { stopped: false, detail: "Guest process identity is unavailable; eviction cannot be verified" };
        await pause(25);
      }
      let stopped = await stopGuestGroup(guest, mode === "force" ? "KILL" : "TERM", timeoutMs);
      if (!stopped && mode !== "force") stopped = await stopGuestGroup(guest, "KILL", timeoutMs);
      if (!stopped) return { stopped: false, detail: "Owned Linux process group is still releasing resources" };
      // Close only the transport, and only after every owned worker is gone.
      if (!exited(child)) child.kill("SIGKILL");
      await waitForExit(child, Math.min(timeoutMs, 2_000));
      return { stopped: true, detail: "Linux process group eviction verified" };
    }
    if (exited(child)) return { stopped: true };
    if (process.platform === "win32") {
      if (!child.pid) return { stopped: false, detail: "Process identity is unavailable" };
      // Node signals on Windows terminate a single process. Include its tree.
      try { await execFileAsync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: timeoutMs }); }
      catch (error) { if (!exited(child)) throw error; }
    } else child.kill(mode === "force" ? "SIGKILL" : "SIGTERM");
    if (!await waitForExit(child, timeoutMs) && mode !== "force") {
      child.kill("SIGKILL");
      await waitForExit(child, timeoutMs);
    }
    return { stopped: exited(child) };
  } catch (error) {
    // Do not include execFile's command/source/arguments in operational errors.
    const failure = error as { code?: unknown };
    return { stopped: false, detail: `Process eviction verification failed (${String(failure.code ?? "unknown")})` };
  }
}

async function stopGuestGroup(guest: ManagedGuestProcess, signal: "TERM" | "KILL", timeoutMs: number): Promise<boolean> {
  const { stdout } = await execFileAsync("wsl.exe", [
    "-d", guest.distribution, "-u", guest.user ?? "root", "--exec", "python3", "-c", GUEST_STOP,
    String(guest.pid), guest.startTime!, signal, String(Math.min(timeoutMs, 10_000)), guest.lockPath ?? "/tmp/fitz-model-owner.lock",
  ], { windowsHide: true, timeout: Math.min(timeoutMs, 10_000) + 5_000, maxBuffer: 64 * 1024 });
  const result = stdout.trim();
  if (result !== "stopped" && result !== "running") throw new Error("Unexpected guest eviction response");
  return result === "stopped";
}

const GUEST_STOP = `
import fcntl, os, pathlib, signal, sys, time
pid, start, sig, timeout = int(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])
def stat(path):
    try:
        return path.read_text().rsplit(")", 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
leader = stat(pathlib.Path("/proc") / str(pid) / "stat")
if leader is not None and leader[19] != start:
    print("stopped")  # PID reuse: never signal a new owner.
    sys.exit(0)
try:
    os.killpg(pid, getattr(signal, "SIG" + sig))
except ProcessLookupError:
    pass
def alive():
    for path in pathlib.Path("/proc").glob("[0-9]*/stat"):
        fields = stat(path)
        if fields and int(fields[2]) == pid and fields[0] not in ("Z", "X"):
            return True
    return False
def lock_released():
    try:
        with open(sys.argv[5], "rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False
    except FileNotFoundError:
        return True  # The runtime may have restarted and cleared /tmp.
deadline = time.monotonic() + timeout / 1000
while alive() or not lock_released():
    if time.monotonic() >= deadline:
        print("running")
        break
    time.sleep(0.05)
else:
    print("stopped")
`;

const GUEST_RECOVER = `
import os, pathlib, signal, sys, time
def stat(path):
    try:
        return path.read_text().rsplit(")", 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
def alive(pid):
    for path in pathlib.Path("/proc").glob("[0-9]*/stat"):
        fields = stat(path)
        if fields and int(fields[2]) == pid and fields[0] not in ("Z", "X"):
            return True
    return False
for receipt in pathlib.Path("/tmp").glob("fitz-model-owner-" + sys.argv[1] + "-*.pid"):
    parts = receipt.read_text().strip().split(":")
    if len(parts) != 2 or not all(part.isdigit() for part in parts):
        raise RuntimeError("Invalid ownership receipt")
    pid, start = int(parts[0]), parts[1]
    leader = stat(pathlib.Path("/proc") / str(pid) / "stat")
    if leader is None or leader[19] == start:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(pid, sig)
            except ProcessLookupError:
                pass
            deadline = time.monotonic() + 10
            while alive(pid) and time.monotonic() < deadline:
                time.sleep(0.05)
            if not alive(pid):
                break
        if alive(pid):
            print("running")
            sys.exit(0)
    receipt.unlink()
print("stopped")
`;

function exited(child: ChildProcessWithoutNullStreams): boolean { return child.exitCode !== null || child.signalCode !== null; }
function pause(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = () => finish(true);
    const timeout = setTimeout(() => finish(false), timeoutMs);
    const finish = (value: boolean) => { clearTimeout(timeout); child.off("exit", done); resolve(value); };
    child.once("exit", done);
  });
}
