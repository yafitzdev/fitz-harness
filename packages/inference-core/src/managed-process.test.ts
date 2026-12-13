import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: mocks.exec }));
import { captureManagedProcessLines, stopManagedProcess, type ManagedGuestProcess } from "./managed-process.js";

function owner(bridgeExited = false) {
  const process = Object.assign(new EventEmitter(), { exitCode: bridgeExited ? 0 : null, signalCode: null, stderr: new PassThrough(), kill: vi.fn() });
  process.kill.mockImplementation(() => { process.exitCode = 0; process.emit("exit", 0); return true; });
  return { process: process as unknown as ChildProcessWithoutNullStreams, guestProcess: { distribution: "test", user: "engine-user", pid: 1234, startTime: "456" } };
}
beforeEach(() => { mocks.exec.mockReset(); });

describe("managed process eviction barrier", () => {
  it("does not report eviction when the bridge exited but Linux workers are still alive", async () => {
    mocks.exec.mockImplementation((_file, _args, _opts, callback) => callback(null, { stdout: "running" }));
    const instance = owner(true);
    expect(await stopManagedProcess(instance, "graceful", 100)).toMatchObject({ stopped: false });
    expect(mocks.exec.mock.calls.map((c) => c[1].at(-3))).toEqual(["TERM", "KILL"]);
    expect(instance.process.kill).not.toHaveBeenCalled();
  });
  it("waits for verified guest exit before closing the bridge", async () => {
    const instance = owner();
    let finish!: (error: null, result: { stdout: string }) => void;
    mocks.exec.mockImplementation((_file, _args, _opts, callback) => { finish = callback; });
    const stopped = stopManagedProcess(instance, "force", 100);
    expect(instance.process.kill).not.toHaveBeenCalled();
    finish(null, { stdout: "stopped" });
    await expect(stopped).resolves.toMatchObject({ stopped: true });
    expect(instance.process.kill).toHaveBeenCalledOnce();
    expect(mocks.exec.mock.calls[0]![1].slice(-5)).toEqual(["1234", "456", "KILL", "100", "/tmp/fitz-model-owner.lock"]);
    expect(mocks.exec.mock.calls[0]![1]).toContain("engine-user");
  });
  it("fails closed on WSL or permission errors instead of losing ownership", async () => {
    mocks.exec.mockImplementation((_file, _args, _opts, callback) => callback(Object.assign(new Error("secret command"), { code: "EACCES" })));
    const instance = owner(true);
    await expect(stopManagedProcess(instance, "force", 100)).resolves.toEqual({ stopped: false, detail: "Process eviction verification failed (EACCES)" });
  });
  it("refuses to certify an untracked guest", async () => {
    const instance = owner(true);
    delete (instance.guestProcess as ManagedGuestProcess).pid;
    expect(await stopManagedProcess(instance, "force", 0)).toMatchObject({ stopped: false });
    expect(mocks.exec).not.toHaveBeenCalled();
  });
  it("does not mistake drained transport pipes for proof that an untracked guest exited", async () => {
    const instance = owner(true);
    delete (instance.guestProcess as ManagedGuestProcess).pid;
    instance.process.stderr.resume();
    instance.process.stderr.push(null);
    await new Promise<void>((resolve) => instance.process.stderr.on("end", resolve));
    expect(await stopManagedProcess(instance, "force", 0)).toMatchObject({ stopped: false });
  });
  it("accepts an explicit pre-exec lock rejection without claiming the other owner stopped", async () => {
    const instance = owner(true);
    delete (instance.guestProcess as ManagedGuestProcess).pid;
    (instance.guestProcess as ManagedGuestProcess).launchRejected = true;
    expect(await stopManagedProcess(instance, "force", 0)).toMatchObject({ stopped: true });
    expect(mocks.exec).not.toHaveBeenCalled();
  });
  it("parses identity receipts split across arbitrary pipe chunks", async () => {
    const stream = new PassThrough();
    const guest: ManagedGuestProcess = { distribution: "test" };
    const logs: string[] = [];
    captureManagedProcessLines(stream, logs, "stderr", guest);
    stream.write("__FITZ_GUEST_PRO");
    stream.write("CESS=1234:456\nloading 50");
    stream.end("%\n");
    await new Promise<void>((resolve) => stream.on("end", resolve));
    expect(guest).toMatchObject({ pid: 1234, startTime: "456" });
    expect(logs).toContain("stderr: loading 50%");
  });
});
