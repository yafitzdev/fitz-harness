import { describe, expect, it, vi } from "vitest";
import { TailscaleDesktopLifecycle, type TailscaleCommandRunner } from "./tailscale-desktop-lifecycle.js";

function serviceOutput(state: number): string { return `SERVICE_NAME: Tailscale\n        STATE              : ${state}`; }

describe("TailscaleDesktopLifecycle", () => {
  it("starts the Windows service and tray with Fitz, then closes both", async () => {
    let serviceState = 1;
    let trayRunning = false;
    const calls: Array<[string, readonly string[]]> = [];
    const run: TailscaleCommandRunner = vi.fn(async (file, args) => {
      calls.push([file, args]);
      if (file === "sc.exe" && args[0] === "query") return serviceOutput(serviceState);
      if (file === "sc.exe" && args[0] === "start") { serviceState = 4; return ""; }
      if (file === "sc.exe" && args[0] === "stop") { serviceState = 1; return ""; }
      if (file === "tasklist.exe") return trayRunning ? '"tailscale-ipn.exe","42"' : "INFO: No tasks are running";
      if (file === "taskkill.exe") { trayRunning = false; return ""; }
      if (file.endsWith("\\tailscale.exe")) return "";
      throw new Error(`Unexpected command: ${file}`);
    });
    const launchTray = vi.fn(() => { trayRunning = true; });
    const lifecycle = new TailscaleDesktopLifecycle({ platform: "win32", programFiles: "C:\\Program Files", exists: () => true, run, launchTray, wait: async () => undefined });

    await lifecycle.start();
    expect(serviceState).toBe(4);
    expect(launchTray).toHaveBeenCalledWith("C:\\Program Files\\Tailscale\\tailscale-ipn.exe");

    await lifecycle.stop();
    expect(serviceState).toBe(1);
    expect(calls).toContainEqual(["C:\\Program Files\\Tailscale\\tailscale.exe", ["up", "--timeout=10s"]]);
    expect(calls).toContainEqual(["C:\\Program Files\\Tailscale\\tailscale.exe", ["down"]]);
    expect(calls).toContainEqual(["taskkill.exe", ["/F", "/IM", "tailscale-ipn.exe", "/T"]]);
    expect(calls).toContainEqual(["sc.exe", ["stop", "Tailscale"]]);
  });

  it("adopts an already-running Tailscale instance and still stops it on quit", async () => {
    let serviceState = 4;
    let trayRunning = true;
    const run: TailscaleCommandRunner = vi.fn(async (file, args) => {
      if (file === "sc.exe" && args[0] === "query") return serviceOutput(serviceState);
      if (file === "sc.exe" && args[0] === "stop") { serviceState = 1; return ""; }
      if (file === "tasklist.exe") return trayRunning ? "tailscale-ipn.exe" : "";
      if (file === "taskkill.exe") { trayRunning = false; return ""; }
      if (file.endsWith("\\tailscale.exe") || file === "tailscale.exe") return "";
      throw new Error(`Unexpected command: ${file}`);
    });
    const launchTray = vi.fn();
    const lifecycle = new TailscaleDesktopLifecycle({ platform: "win32", run, launchTray, wait: async () => undefined });

    await lifecycle.start();
    expect(launchTray).not.toHaveBeenCalled();
    await lifecycle.stop();
    expect(serviceState).toBe(1);
  });

  it("disconnects cleanly when Windows does not permit stopping the service", async () => {
    let trayRunning = true;
    const run: TailscaleCommandRunner = vi.fn(async (file, args) => {
      if (file === "sc.exe" && args[0] === "query") return serviceOutput(4);
      if (file === "sc.exe" && args[0] === "stop") throw new Error("Access is denied");
      if (file === "tasklist.exe") return trayRunning ? "tailscale-ipn.exe" : "";
      if (file === "taskkill.exe") { trayRunning = false; return ""; }
      if (file.endsWith("\\tailscale.exe") || file === "tailscale.exe") return "";
      throw new Error(`Unexpected command: ${file}`);
    });
    const lifecycle = new TailscaleDesktopLifecycle({ platform: "win32", run, wait: async () => undefined });

    await lifecycle.start();
    await expect(lifecycle.stop()).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledWith(expect.stringMatching(/tailscale\.exe$/i), ["down"]);
  });

  it("does nothing off Windows or when this desktop never started Tailscale", async () => {
    const run = vi.fn<TailscaleCommandRunner>();
    const otherPlatform = new TailscaleDesktopLifecycle({ platform: "linux", run });
    await otherPlatform.start();
    await otherPlatform.stop();
    expect(run).not.toHaveBeenCalled();

    const neverStarted = new TailscaleDesktopLifecycle({ platform: "win32", run });
    await neverStarted.stop();
    expect(run).not.toHaveBeenCalled();
  });
});
