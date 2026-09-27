import { describe, expect, it, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({ bind: vi.fn(), exec: vi.fn() }));
vi.mock("@fitz/inference-core", () => ({ canBindPort: mocks.bind }));
vi.mock("node:child_process", () => ({ execFile: mocks.exec }));
import { allocateManagedPort, signalGuestGroup, waitForGuestGroupExit } from "./managed-linux-process.js";

beforeEach(() => {
  mocks.bind.mockReset().mockResolvedValue(true);
  mocks.exec.mockReset().mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: "available" }));
});

describe("managed Linux ports and process groups", () => {
  it("skips a pair when only its auxiliary port is occupied in WSL", async () => {
    mocks.exec
      .mockImplementationOnce((_file, _args, _options, callback) => callback(null, { stdout: "occupied" }))
      .mockImplementationOnce((_file, _args, _options, callback) => callback(null, { stdout: "occupied" }))
      .mockImplementationOnce((_file, _args, _options, callback) => callback(null, { stdout: "available" }));
    await expect(allocateManagedPort({ distribution: "test" }, { host: "127.0.0.1", port: 19000 }, 2)).resolves.toBe(19002);
    expect(mocks.exec.mock.calls.map(call => call[1].slice(-3))).toEqual([
      ["127.0.0.1", "19000", "2"], ["127.0.0.1", "19001", "2"], ["127.0.0.1", "19002", "2"],
    ]);
    expect(mocks.bind.mock.calls).toContainEqual(["127.0.0.1", 19001]);
    expect(mocks.bind.mock.calls).toContainEqual(["127.0.0.1", 19003]);
  });

  it("skips Windows ports before probing WSL", async () => {
    mocks.bind.mockImplementation(async (_host, port) => port !== 19001);
    await expect(allocateManagedPort({ distribution: "test" }, { host: "127.0.0.1", port: 19000 }, 2)).resolves.toBe(19002);
    expect(mocks.exec).toHaveBeenCalledTimes(1);
  });

  it("does not mistake a broken WSL probe for an available port", async () => {
    mocks.exec.mockImplementation((_file, _args, _options, callback) => callback(new Error("WSL unavailable")));
    await expect(allocateManagedPort({ distribution: "test" }, { host: "127.0.0.1", port: 19000 }, 2)).rejects.toThrow("WSL command failed in test");
  });

  it("retries a transient WSL failure and keeps Python source out of the error", async () => {
    const transient = Object.assign(new Error("Command failed: long source"), {
      code: 4294967295, stdout: "C\\0a\\0t\\0a\\0s\\0t\\0r\\0o\\0p\\0h\\0i\\0c\\0 \\0f\\0a\\0i\\0l\\0u\\0r\\0e", stderr: "",
    });
    mocks.exec
      .mockImplementationOnce((_file, _args, _options, callback) => callback(transient))
      .mockImplementationOnce((_file, _args, _options, callback) => callback(null, { stdout: "available" }));
    await expect(allocateManagedPort({ distribution: "test" }, { host: "127.0.0.1", port: 19000 }, 2)).resolves.toBe(19000);
    expect(mocks.exec).toHaveBeenCalledTimes(2);
    expect(mocks.exec.mock.calls[0]![1]).toContain("--exec");
  });

  it("targets the managed process group and waits for live children", async () => {
    const group = { distribution: "test", processGroupId: 1234 };
    mocks.exec.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: "" }));
    await signalGuestGroup(group, "KILL");
    expect(mocks.exec.mock.calls[0]![1].slice(-2)).toEqual(["1234", "KILL"]);
    expect(mocks.exec.mock.calls[0]![1][7]).toContain("os.killpg");
    mocks.exec.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: "running" }));
    await expect(waitForGuestGroupExit(group, 100)).resolves.toBe(false);
    mocks.exec.mockImplementation((_file, _args, _options, callback) => callback(null, { stdout: "stopped" }));
    await expect(waitForGuestGroupExit(group, 100)).resolves.toBe(true);
  });
});
