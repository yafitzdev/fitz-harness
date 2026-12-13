import { describe, expect, it, vi } from "vitest";
import { artifactFileMetadata, prepareArtifactUpload } from "./artifact-upload.js";

describe("artifact upload sources", () => {
  it("uploads memory-backed clipboard Files as bytes without a path or temporary file", async () => {
    const file = new File([new Uint8Array([0, 127, 128, 255])], "clipboard.png", { type: "image/png" });
    const payload = await prepareArtifactUpload("session-1", file, () => "");
    expect(payload).toEqual({ sessionId: "session-1", name: "clipboard.png", mimeType: "image/png", bytes: new Uint8Array([0, 127, 128, 255]) });
    expect(payload).not.toHaveProperty("path");
  });
  it("keeps disk files streaming rather than reading their whole contents", async () => {
    const file = new File(["disk"], "photo.jpg");
    const read = vi.spyOn(file, "arrayBuffer");
    await expect(prepareArtifactUpload("s", file, () => "C:\\images\\photo.jpg")).resolves.toEqual({ sessionId: "s", path: "C:\\images\\photo.jpg", name: "photo.jpg", mimeType: "image/jpeg" });
    expect(read).not.toHaveBeenCalled();
  });
  it("supports unnamed and type-less Files and preserves international names", async () => {
    expect(artifactFileMetadata(new File(["x"], "", { type: "image/png" }))).toEqual({ name: "attachment.png", mimeType: "image/png" });
    const payload = await prepareArtifactUpload("s", new File(["x"], "旅行 🐱.webp"), () => "");
    expect(payload).toMatchObject({ name: "旅行 🐱.webp", mimeType: "image/webp" });
    expect(artifactFileMetadata(new File(["x"], "C:\\folder\\name\n.png"))).toMatchObject({ name: "name_.png" });
  });
  it("enforces modality limits before allocating bytes, and rejects empty or incomplete reads", async () => {
    const large = new File(["x"], "large.png", { type: "image/png" });
    Object.defineProperty(large, "size", { value: 25_000_001 });
    const read = vi.spyOn(large, "arrayBuffer");
    await expect(prepareArtifactUpload("s", large, () => "")).rejects.toThrow("max 25 MB");
    expect(read).not.toHaveBeenCalled();
    await expect(prepareArtifactUpload("s", new File([], "empty.png", { type: "image/png" }), () => "")).rejects.toThrow("empty");
    const truncated = new File(["abc"], "a.png", { type: "image/png" });
    vi.spyOn(truncated, "arrayBuffer").mockResolvedValue(new ArrayBuffer(1));
    await expect(prepareArtifactUpload("s", truncated, () => "")).rejects.toThrow("completely");
  });
  it("surfaces unreadable files and rejects malformed metadata before uploading", async () => {
    const file = new File(["x"], "image.png", { type: "image/png" });
    vi.spyOn(file, "arrayBuffer").mockRejectedValue(new Error("clipboard read failed"));
    await expect(prepareArtifactUpload("s", file, () => "")).rejects.toThrow("clipboard read failed");
    await expect(prepareArtifactUpload("", file, () => "")).rejects.toThrow("Session ID");
    await expect(prepareArtifactUpload("s", new File(["x"], "a", { type: "invalid" }), () => "")).rejects.toThrow("MIME");
  });
});
