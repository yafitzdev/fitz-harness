import { describe, expect, it, vi } from "vitest";
import type { DesktopBridge } from "./preload.js";
const mocks = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn(async (_channel: string, _input: unknown) => ({ status: 201, body: '{}' })), path: vi.fn(() => "") }));
vi.mock("electron", () => ({ contextBridge: { exposeInMainWorld: mocks.expose }, ipcRenderer: { invoke: mocks.invoke }, webUtils: { getPathForFile: mocks.path } }));
await import("./preload.js");
const bridge = mocks.expose.mock.calls[0]![1] as DesktopBridge;
describe("desktop preload artifact uploads", () => {
  it("forwards a clipboard image as cloneable bytes, not a DOM File", async () => {
    const file = new File(["clipboard"], "image.png", { type: "image/png" });
    await bridge.uploadArtifact({ sessionId: "s", file });
    expect(mocks.invoke).toHaveBeenLastCalledWith("fitz:upload-artifact", expect.objectContaining({ sessionId: "s", name: "image.png", bytes: expect.any(Uint8Array) }));
    const input = mocks.invoke.mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(input).not.toHaveProperty("file"); expect(input).not.toHaveProperty("path");
  });
});
