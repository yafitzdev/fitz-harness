import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { MANAGED_LINUX_SHELL, managedLinuxLaunchScript, captureManagedProcessLines, waitForManagedProcessSpawn, stopManagedProcess, recoverManagedRuntime } from "../packages/inference-core/dist/index.js";

// Exercises real WSL process trees with tiny dummy workers, no model or GPU.
const distribution = process.env.FITZ_PROCESS_SMOKE_DISTRO;
if (!distribution) throw new Error("Set FITZ_PROCESS_SMOKE_DISTRO to an available test WSL distribution");
const ownerId = `smoke-${randomUUID()}`;
const lock = `/tmp/fitz-process-${ownerId}.lock`;
const owners = [];
async function launch(withDelayedLockRelease = false) {
  const guestProcess = { distribution, user: "root", lockPath: lock };
  const worker = "import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); signal.signal(signal.SIGHUP, signal.SIG_IGN); print('worker-ready',flush=True); time.sleep(60)";
  const delayedLock = withDelayedLockRelease
    ? "subprocess.Popen([sys.executable,'-c','import time; time.sleep(3)'], start_new_session=True, pass_fds=(9,), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); "
    : "";
  const source = `import subprocess,sys,time,signal; signal.signal(signal.SIGHUP,signal.SIG_IGN); ${delayedLock}subprocess.Popen([sys.executable,'-c',${JSON.stringify(worker)}]); time.sleep(60)`;
  const process = spawn("wsl.exe", ["-d", distribution, "-u", "root", "--", ...MANAGED_LINUX_SHELL, "python3", "-c", source], { windowsHide: true, stdio: "pipe" });
  const logs = [];
  captureManagedProcessLines(process.stdout, logs, "stdout");
  captureManagedProcessLines(process.stderr, logs, "stderr", guestProcess);
  const owner = { process, guestProcess, logs };
  owners.push(owner);
  process.stdin.end(managedLinuxLaunchScript(false, ownerId).replaceAll("/tmp/fitz-model-owner.lock", lock));
  await waitForManagedProcessSpawn(process);
  return owner;
}
async function until(predicate) {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Process smoke timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
try {
  const first = await launch();
  await until(() => first.logs.some((line) => line.includes("worker-ready")));
  assert.ok(first.guestProcess.pid && first.guestProcess.startTime);
  const blocked = await launch();
  await until(() => blocked.process.exitCode !== null);
  assert.equal(blocked.process.exitCode, 73);
  assert.equal(blocked.guestProcess.pid, undefined);
  assert.equal((await stopManagedProcess(blocked, "force", 1000)).stopped, true);
  console.log("PASS: another owner cannot launch while the process group holds the lock");

  first.process.kill("SIGKILL");
  await until(() => first.process.signalCode !== null || first.process.exitCode !== null);
  assert.equal((await stopManagedProcess(first, "graceful", 1000)).stopped, true);
  console.log("PASS: eviction verifies Linux workers after the Windows bridge has exited");

  const replacement = await launch();
  await until(() => replacement.logs.some((line) => line.includes("worker-ready")));
  assert.equal((await stopManagedProcess(replacement, "force", 1000)).stopped, true);
  console.log("PASS: the next owner launches after verified release");

  const delayed = await launch(true);
  await until(() => delayed.logs.some((line) => line.includes("worker-ready")));
  assert.equal((await stopManagedProcess(delayed, "force", 100)).stopped, false);
  assert.equal((await stopManagedProcess(delayed, "force", 5000)).stopped, true);
  console.log("PASS: eviction waits for inherited runtime locks even after the main group exits");

  const orphan = await launch();
  await until(() => orphan.logs.some((line) => line.includes("worker-ready")));
  orphan.process.kill("SIGKILL");
  await until(() => orphan.process.signalCode !== null || orphan.process.exitCode !== null);
  assert.equal((await recoverManagedRuntime({ distribution }, ownerId)).stopped, true);
  console.log("PASS: a new host recovers the exact prior owner from its durable receipt");
} finally {
  const reports = await Promise.all(owners.map((owner) => stopManagedProcess(owner, "force", 1000)));
  assert.ok(reports.every((report) => report.stopped), "A test process could not be evicted");
  assert.equal((await recoverManagedRuntime({ distribution }, ownerId)).stopped, true);
  execFileSync("wsl.exe", ["-d", distribution, "-u", "root", "--exec", "rm", "--", lock], { windowsHide: true });
  assert.equal((await stopManagedProcess(owners[0], "force", 1000)).stopped, true);
  console.log("PASS: repeated eviction tolerates cleared runtime lock files");
}
