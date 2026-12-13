import { describe, expect, it, vi } from "vitest";
import { MediaActionClient } from "./media-action-client.js";

describe("MediaActionClient", () => {
  it("reuses the admission identity after a lost response and deduplicates concurrent clicks", async () => {
    const api = vi.fn().mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ data: { id: "job", modality: "image", status: "queued" } });
    const client = new MediaActionClient(api);
    await expect(client.submit("/job/edits", { prompt: "blue" })).rejects.toThrow("response lost");
    const retry = client.submit("/job/edits", { prompt: "blue" });
    expect(client.submit("/job/edits", { prompt: "blue" })).toBe(retry);
    await retry;
    expect(api.mock.calls[0]![2].clientRequestId).toBe(api.mock.calls[1]![2].clientRequestId);
    await client.submit("/job/edits", { prompt: "blue" });
    expect(api.mock.calls[2]![2].clientRequestId).not.toBe(api.mock.calls[1]![2].clientRequestId);
  });
});
