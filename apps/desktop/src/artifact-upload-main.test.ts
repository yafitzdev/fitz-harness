import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactUploadSource } from "./artifact-upload-main.js";
import { HostClient } from "./host-client.js";

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const metadata = { sessionId: "s", name: "memory.png", mimeType: "image/png" };
describe("main-process binary artifact boundary", () => {
  it("preserves byte offsets across IPC buffers and sends an authenticated raw upload", async () => {
    const upload = artifactUploadSource({ ...metadata, bytes: new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4) });
    expect(upload.size).toBe(3);
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      expect([...init!.body as unknown as Uint8Array]).toEqual([1, 2, 3]);
      return new Response('{"data":{"id":"clipboard-artifact"}}', { status: 201 });
    });
    const client = new HostClient({ origin: new URL("http://127.0.0.1:8787"), getToken: () => "local-device-token", fetch: request });
    await expect(client.request(`/api/v1/sessions/${upload.sessionId}/artifacts/content`, {
      method: "POST", rawBody: upload.body, headers: { "content-type": "application/x-fitz-artifact", "content-length": String(upload.size), "x-fitz-artifact-name": encodeURIComponent(upload.name), "x-fitz-artifact-mime": upload.mimeType },
    })).resolves.toMatchObject({ status: 201 });
    expect(request).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer local-device-token", "content-length": "3" }) }));
    upload.dispose();
  });
  it("streams a real disk file and retains metadata", async () => {
    const directory = mkdtempSync(join(tmpdir(), "fitz-upload-test-")); directories.push(directory);
    const path = join(directory, "disk.png"); writeFileSync(path, new Uint8Array([1, 2, 3]));
    const upload = artifactUploadSource({ ...metadata, path });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of upload.body as unknown as Readable) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
      expect(upload.size).toBe(3);
    } finally { upload.dispose(); }
    expect(() => artifactUploadSource({ ...metadata, path: directory })).toThrow("not a file");
  });
  it("rejects ambiguous sources, malformed binary data, empty files and oversize payloads", () => {
    for (const value of [null, [], metadata, { ...metadata, path: "relative.png" }, { ...metadata, bytes: [1, 2] },
      { ...metadata, bytes: new Uint8Array() }, { ...metadata, path: "C:\\fake.png", bytes: new Uint8Array([1]) },
      { ...metadata, mimeType: "image/png\r\nx-header: bad", bytes: new Uint8Array([1]) },
      { ...metadata, bytes: new Uint8Array(25_000_001) }]) expect(() => artifactUploadSource(value)).toThrow();
  });
});
