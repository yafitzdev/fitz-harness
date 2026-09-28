import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveRuntimePaths } from "./runtime-paths.js";
import { createNInferModelRegistration, NInferRuntimeManager } from "./ninfer-runtime.js";

describe("managed NInfer runtime", () => {
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  it("uses the shared managed Linux distribution beside application data", async () => {
    const run = vi.fn(async () => ({ stdout: "\r\n", stderr: "" }));
    const paths = resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry", FITZ_RUNTIME_ROOT: "D:\\fitz-runtimes" });
    const runtime = new NInferRuntimeManager({ paths, platform: "win32", run });

    expect(runtime.layout).toMatchObject({
      id: "inference-linux",
      distribution: "wsl-inference",
      hostRoot: "D:\\fitz-runtimes\\inference-linux",
      modelRoot: "/llm/models/ninfer",
      executable: "/llm/engines/ninfer/build/apps/ninfer-serve",
    });
    await expect(runtime.status()).resolves.toMatchObject({
      available: true,
      state: "not-installed",
      stage: "not-installed",
    });
    expect(run).toHaveBeenCalledWith("wsl.exe", ["--list", "--quiet"], { timeout: 15_000 });
  });

  it("recognizes an installed engine and model as ready", async () => {
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args.includes("--list")) return { stdout: "wsl-inference\0\r\0\n\0", stderr: "" };
      if (args.includes("test")) return { stdout: "", stderr: "" };
      if (args.some((value) => value.endsWith("qwen3_8_27b_nvfp4.ninfer"))) return { stdout: "21492695040\n", stderr: "" };
      throw new Error("missing");
    });
    const paths = resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" });
    const runtime = new NInferRuntimeManager({ paths, platform: "win32", run });
    await expect(runtime.status()).resolves.toMatchObject({ state: "ready", stage: "ready", progress: 100 });
  });

  it("recognizes an ext-only Flash Next installation as ready", async () => {
    const current = "qwen3_8_flash_next_nvfp4.ninfer";
    const extExecutable = "/llm/engines/ninfer-ext/build/apps/ninfer-serve";
    const artifactBytes = new Map([
      [current, 32_000_000_000],
      [`${current}.part-0001`, 32_000_000_000],
      [`${current}.part-0002`, 32_000_000_000],
      [`${current}.part-0003`, 30_857_912_580],
    ]);
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args.includes("--list")) return { stdout: "wsl-inference\0\r\0\n\0", stderr: "" };
      if (args.includes("stat")) {
        if (!args.at(-1)?.startsWith("/llm/models/ninfer-ext/")) throw new Error("wrong engine directory");
        const fileName = args.at(-1)?.split("/").at(-1) ?? "";
        const bytes = artifactBytes.get(fileName);
        if (bytes !== undefined) return { stdout: `${bytes}\n`, stderr: "" };
        throw new Error("missing");
      }
      if (args.includes("test")) {
        if (args.at(-1) === extExecutable || args.at(-1)?.endsWith("libcudart.so.13")) return { stdout: "", stderr: "" };
        throw new Error("missing");
      }
      throw new Error("unexpected command");
    });
    const runtime = new NInferRuntimeManager({ paths: resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" }), platform: "win32", run });

    const status = await runtime.status();

    expect(status).toMatchObject({ state: "ready" });
    expect(status.models).toContainEqual(expect.objectContaining({
      id: "qwen3.8-flash-next-nvfp4",
      fileName: current,
      runtimePresent: true,
      runtimeBytes: 126_857_912_580,
    }));
    expect(run).not.toHaveBeenCalledWith("wsl.exe", expect.arrayContaining([runtime.layout.executable]), expect.anything());
  });

  it("reports the official Qwen 3.6 artifact as the installed model", async () => {
    const current = "qwen3_6_35b_a3b.ninfer";
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args.includes("--list")) return { stdout: "wsl-inference\0\r\0\n\0", stderr: "" };
      if (args.includes("test")) return { stdout: "", stderr: "" };
      if (args.some((value) => value.endsWith(current))) return { stdout: "21492695040\n", stderr: "" };
      throw new Error("missing");
    });
    const runtime = new NInferRuntimeManager({ paths: resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" }), platform: "win32", run });

    const status = await runtime.status();

    expect(status).toMatchObject({ state: "ready" });
    expect(status.models).toContainEqual(expect.objectContaining({ id: "qwen3.6-35b-a3b", fileName: current, runtimePresent: true }));
  });

  it("does not report an incompatible third-party export as an installed official model", async () => {
    const unsupported = "Qwen3.6-35B-A3B-NVFP4-ninfer-v3.ninfer";
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args.includes("--list")) return { stdout: "wsl-inference\0\r\0\n\0", stderr: "" };
      if (args.includes("test")) return { stdout: "", stderr: "" };
      if (args.some((value) => value.endsWith(unsupported))) return { stdout: "21895523588\n", stderr: "" };
      throw new Error("missing");
    });
    const runtime = new NInferRuntimeManager({ paths: resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" }), platform: "win32", run });

    const status = await runtime.status();

    expect(status).toMatchObject({ state: "not-installed" });
    expect(status.models).toContainEqual(expect.objectContaining({
      id: "qwen3.6-35b-a3b",
      fileName: "qwen3_6_35b_a3b.ninfer",
      runtimePresent: false,
    }));
  });

  it("does not pretend the runtime is available on native non-Windows hosts", async () => {
    const paths = resolveRuntimePaths({ FITZ_LLM_ROOT: "/tmp/registry" });
    const runtime = new NInferRuntimeManager({ paths, platform: "linux" });
    await expect(runtime.status()).resolves.toMatchObject({ available: false, state: "unavailable" });
    expect(() => runtime.startProvisioning()).toThrow(/requires Windows/);
  });

  it("describes runtime-resident model payloads without duplicating them on Windows", () => {
    const paths = resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" });
    const runtime = new NInferRuntimeManager({ paths, platform: "win32", run: vi.fn() });
    expect(createNInferModelRegistration({
      id: "qwen3.8-27b-nvfp4",
      fileName: "qwen3_8_27b_nvfp4.ninfer",
      bytes: 21_492_695_040,
      sha256: "abc123",
    }, runtime.layout)).toEqual({
      schemaVersion: 1,
      id: "qwen3.8-27b-nvfp4",
      engine: "ninfer",
      format: "ninfer",
      payload: {
        backend: "runtime-filesystem",
        runtimeId: "inference-linux",
        path: "/llm/models/ninfer/qwen3_8_27b_nvfp4.ninfer",
      },
      bytes: 21_492_695_040,
      sha256: "abc123",
    });
  });

  it("registers Flash Next under its own engine and payload directory", () => {
    const runtime = new NInferRuntimeManager({ paths: resolveRuntimePaths({ FITZ_LLM_ROOT: "D:\\registry" }), platform: "win32", run: vi.fn() });
    expect(createNInferModelRegistration({
      id: "qwen3.8-flash-next-nvfp4", fileName: "qwen3_8_flash_next_nvfp4.ninfer", bytes: 126_857_912_580, sha256: "test",
    }, runtime.layout)).toMatchObject({
      engine: "ninfer-ext", format: "ninfer",
      payload: { path: "/llm/models/ninfer-ext/qwen3_8_flash_next_nvfp4.ninfer" },
    });
  });

  it("provisions CUDA and every NInfer dependency inside wsl-inference", async () => {
    const root = await mkdtemp(join(tmpdir(), "fitz-ninfer-runtime-"));
    temporaryDirectories.push(root);
    const paths = resolveRuntimePaths({
      FITZ_DATA_ROOT: join(root, "data"),
      FITZ_LLM_ROOT: join(root, "registry"),
      FITZ_RUNTIME_ROOT: join(root, "runtimes"),
    });
    await mkdir(paths.llmRoot, { recursive: true });
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args.includes("--list")) return { stdout: "wsl-inference\0\r\0\n\0", stderr: "" };
      if (args.includes("stat")) {
        const path = args.at(-1) ?? "";
        if (path.endsWith("qwen3_8_27b_nvfp4.ninfer")) return { stdout: "21492695040\n", stderr: "" };
        throw new Error("missing");
      }
      if (args.includes("sh") && args.at(-1)?.includes("sha256sum")) return { stdout: "abc123\n", stderr: "" };
      return { stdout: "", stderr: "" };
    });
    const runtime = new NInferRuntimeManager({ paths, platform: "win32", run });

    runtime.startProvisioning();
    await runtime.waitForIdle();

    const calls = run.mock.calls.map(([, args]) => args as string[]);
    expect(calls.every((args) => !args.includes("Ubuntu"))).toBe(true);
    expect(calls.filter((args) => args.includes("-d")).every((args) => args.includes("wsl-inference"))).toBe(true);
    expect(calls.some((args) => args.at(-1)?.includes("cuda-keyring_1.1-1_all.deb"))).toBe(true);
    expect(calls.some((args) => args.at(-1)?.includes("cuda-cudart-13-1"))).toBe(true);
    await expect(runtime.status()).resolves.toMatchObject({ state: "ready" });
  });
});
