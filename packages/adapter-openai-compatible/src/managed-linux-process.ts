import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canBindPort, type PortAllocation } from "@fitz/inference-core";

const execFileAsync = promisify(execFile);
export interface LinuxTarget { distribution: string; user?: string }
export interface GuestGroup { distribution: string; processGroupId: number }

async function guestPython(target: LinuxTarget, source: string, args: string[]): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // Direct exec preserves the Python source as a single argument.
      const result = await execFileAsync("wsl.exe", [
        "-d", target.distribution, "-u", target.user ?? "root", "--exec", "python3", "-c", source, ...args,
      ], { timeout: 15_000, windowsHide: true });
      return result.stdout.trim();
    } catch (error) {
      const failure = error as Error & { code?: string | number; stdout?: string; stderr?: string };
      const detail = [failure.stderr, failure.stdout]
        .filter(Boolean).join(" ").replaceAll("\\0", "").trim();
      const transient = String(failure.code) === "4294967295" || /WSL_E_UNEXPECTED|Catastrophic failure/i.test(detail);
      if (transient && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        continue;
      }
      throw new Error(
        `WSL command failed in ${target.distribution} (exit ${String(failure.code ?? "unknown")}): ${detail || failure.message.split("\\n")[0]}`,
        { cause: error },
      );
    }
  }
  throw new Error("WSL command failed after retry");
}

export async function allocateManagedPort(target: LinuxTarget, allocation: PortAllocation, count: number): Promise<number> {
  const last = Math.min(allocation.port + 100, 65_536 - count);
  for (let port = allocation.port; port <= last; port += 1) {
    let hostAvailable = true;
    for (let offset = 0; offset < count; offset += 1) {
      if (!await canBindPort(allocation.host, port + offset)) { hostAvailable = false; break; }
    }
    if (!hostAvailable) continue;
    // Hold all probe sockets together so the API and auxiliary ports are checked
    // in the same guest network namespace. The engine still owns the final bind.
    const result = await guestPython(target, `
import errno, socket, sys
sockets = []
try:
    for port in range(int(sys.argv[2]), int(sys.argv[2]) + int(sys.argv[3])):
        sock = socket.socket()
        sockets.append(sock)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((sys.argv[1], port))
        sock.listen(1)
    print("available")
except OSError as error:
    if error.errno not in (errno.EADDRINUSE, errno.EACCES):
        raise
    print("occupied")
finally:
    for sock in sockets:
        sock.close()
`, [allocation.host, String(port), String(count)]);
    if (result === "available") return port;
    if (result !== "occupied") throw new Error("Unexpected WSL port probe response");
  }
  throw new Error("No available port range for the managed Linux engine");
}

export async function signalGuestGroup(group: GuestGroup, signal: "TERM" | "KILL"): Promise<void> {
  await guestPython(group, `
import os, signal, sys
try:
    os.killpg(int(sys.argv[1]), getattr(signal, "SIG" + sys.argv[2]))
except ProcessLookupError:
    pass
`, [String(group.processGroupId), signal]);
}

export async function waitForGuestGroupExit(group: GuestGroup, timeoutMs: number): Promise<boolean> {
  const result = await guestPython(group, `
import pathlib, sys, time
group = int(sys.argv[1])
deadline = time.monotonic() + float(sys.argv[2]) / 1000
def alive():
    for path in pathlib.Path("/proc").glob("[0-9]*/stat"):
        try:
            fields = path.read_text().rsplit(")", 1)[1].split()
            if int(fields[2]) == group and fields[0] not in ("Z", "X"):
                return True
        except (FileNotFoundError, ProcessLookupError):
            pass
    return False
while alive():
    if time.monotonic() >= deadline:
        print("running")
        break
    time.sleep(0.05)
else:
    print("stopped")
`, [String(group.processGroupId), String(Math.min(timeoutMs, 10_000))]);
  if (result !== "stopped" && result !== "running") throw new Error("Unexpected WSL process probe response");
  return result === "stopped";
}
