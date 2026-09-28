import { describe, expect, it, vi } from "vitest";
import { ensureWslReady } from "./ensure-wsl-ready.mjs";

const root = "\\\\wsl.localhost\\wsl-inference\\llm";

describe("ensureWslReady", () => {
  it("starts the configured distribution", async () => {
    const run = vi.fn(async () => ({ stdout: "" }));
    await ensureWslReady(root, { platform: "win32", run });
    expect(run).toHaveBeenCalledExactlyOnceWith(["-d", "wsl-inference", "--", "true"]);
  });

  it("resets an idle WSL VM after a sharing violation and retries once", async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error("ERROR_SHARING_VIOLATION"))
      .mockResolvedValueOnce({ stdout: "" })
      .mockResolvedValueOnce({ stdout: "" })
      .mockResolvedValueOnce({ stdout: "" });
    await ensureWslReady(root, { platform: "win32", run });
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ["-d", "wsl-inference", "--", "true"],
      ["--list", "--running", "--quiet"],
      ["--shutdown"],
      ["-d", "wsl-inference", "--", "true"],
    ]);
  });

  it("leaves active WSL workloads alone if startup fails", async () => {
    const failure = new Error("WSL failed");
    const run = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce({ stdout: "other-distro\0\n" });
    await expect(ensureWslReady(root, { platform: "win32", run })).rejects.toBe(failure);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("skips local and non-Windows model registries", async () => {
    const run = vi.fn();
    await ensureWslReady("C:\\models", { platform: "win32", run });
    await ensureWslReady(root, { platform: "linux", run });
    expect(run).not.toHaveBeenCalled();
  });
});
