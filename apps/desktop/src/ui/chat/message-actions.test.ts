// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { MessageActions } from "./message-actions.js";

describe("MessageActions", () => {
  it("allows editing a visible user turn after submission", () => {
    const onEditBlocked = vi.fn();
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked, copyText: vi.fn(), resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message user";
    const content = document.createElement("div"); content.className = "message-body"; content.textContent = "Waiting";
    article.append(content); document.body.append(article);
    actions.attach(article, content, "user", "Waiting");

    article.querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click();
    expect(onEditBlocked).not.toHaveBeenCalled();
    expect(article.querySelector(".message-inline-editor")).not.toBeNull();
  });

  it("lets an edited message remove retained attachments", async () => {
    let actions!: MessageActions;
    const resend = vi.fn(async (_submission, target: HTMLElement) => { actions.setAttachments(target, []); });
    actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend, regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message user";
    const strip = document.createElement("div"); strip.className = "message-attachments";
    const preview = document.createElement("button"); preview.dataset.attachmentId = "image-1"; strip.append(preview);
    const content = document.createElement("div"); content.className = "message-body"; content.textContent = "Look";
    article.append(strip, content); document.body.append(article);
    const attachment = { id: "image-1", name: "old.png", mimeType: "image/png", kind: "image" };
    actions.attach(article, content, "user", "Look", undefined, [attachment]);

    article.querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click();
    article.querySelector<HTMLButtonElement>('[aria-label="Remove old.png"]')!.click();
    article.querySelector<HTMLTextAreaElement>(".message-inline-editor")!.value = "Look again";
    article.querySelector<HTMLButtonElement>(".message-edit-send")!.click();
    await vi.waitFor(() => expect(resend).toHaveBeenCalledOnce());

    expect(resend).toHaveBeenCalledWith({ text: "Look again", retainedAttachments: [], newAttachments: [] }, article, "Look");
    await vi.waitFor(() => expect(article.querySelector(".message-inline-editor")).toBeNull());
    article.querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click();
    expect(article.querySelector<HTMLTextAreaElement>(".message-inline-editor")?.value).toBe("Look again");
    expect(article.querySelectorAll(".message-edit-attachment")).toHaveLength(0);
  });

  it("lets an edited message attach a new image", async () => {
    const resend = vi.fn(async () => undefined);
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:new-image");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend, regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message user";
    const content = document.createElement("div"); content.className = "message-body"; content.textContent = "Look"; article.append(content); document.body.append(article);
    actions.attach(article, content, "user", "Look");
    article.querySelector<HTMLButtonElement>('[aria-label="Edit message"]')!.click();
    const file = new File(["pixels"], "new.png", { type: "image/png" });
    const input = article.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new Event("change"));
    article.querySelector<HTMLButtonElement>(".message-edit-send")!.click();
    await vi.waitFor(() => expect(resend).toHaveBeenCalledOnce());

    expect(resend.mock.calls[0]?.[0]).toMatchObject({ text: "Look", retainedAttachments: [], newAttachments: [{ file, name: "new.png", kind: "image" }] });
    expect(createObjectURL).toHaveBeenCalledWith(file);
  });

  it("confirms a successful copy inline and restores the copy icon", async () => {
    vi.useFakeTimers();
    const copyText = vi.fn(async () => undefined);
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText, resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article");
    const content = document.createElement("div"); content.textContent = "Copy me"; article.append(content);
    actions.attach(article, content, "assistant", "Copy me", "2026-08-03T10:00:00.000Z");

    const button = article.querySelector<HTMLButtonElement>('[aria-label="Copy message"]')!;
    button.click();
    await Promise.resolve();
    expect(copyText).toHaveBeenCalledWith("Copy me");
    expect(button.getAttribute("aria-label")).toBe("Copied");
    expect(button.classList.contains("copied")).toBe(true);

    vi.advanceTimersByTime(1_200);
    expect(button.getAttribute("aria-label")).toBe("Copy message");
    expect(button.classList.contains("copied")).toBe(false);
    vi.useRealTimers();
  });

  it("adds compact model performance to assistant message metadata", () => {
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message assistant";
    const content = document.createElement("div"); article.append(content);
    actions.attach(article, content, "assistant", "Hello", "2026-08-03T10:00:00.000Z");

    actions.setPerformance(content, {
      id: "usage-1", kind: "chat", status: "completed", routeId: "local", recipeId: "muse-glimmer", modelId: "Muse-Glimmer-30B-UD-Q4_K_XL", executionLane: "gpu",
      enqueuedAt: "2026-08-03T09:59:58.000Z", completedAt: "2026-08-03T10:00:12.000Z",
      ttftMs: 702, generationMs: 12_000, durationMs: 12_702, queueWaitMs: 4,
      promptTokens: 77_771, completionTokens: 1_128,
    });

    const time = article.querySelector<HTMLTimeElement>("time")!;
    expect(time.textContent).toMatch(/ · 702ms TTFT · 94 tok\/s · 77\.8k ctx · Muse-Glimmer-30B-UD-Q4_K_XL$/);
    expect(time.title).toContain("Model: Muse-Glimmer-30B-UD-Q4_K_XL");
    expect(time.title).toContain("Input tokens: 77");
    expect(time.title).toContain("Output tokens: 1");
    expect(time.title).toContain("Total model time: 13s");
  });

  it("uses the recipe ID when provider model telemetry is unavailable", () => {
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message assistant";
    const content = document.createElement("div"); article.append(content);
    actions.attach(article, content, "assistant", "Hello", "2026-08-03T10:00:00.000Z");
    actions.setPerformance(content, { id: "usage-2", kind: "chat", status: "completed", routeId: "local", recipeId: "fallback-recipe", executionLane: "gpu", enqueuedAt: "2026-08-03T10:00:00.000Z", completedAt: "2026-08-03T10:00:01.000Z", promptTokens: 900 });

    expect(article.querySelector("time")?.textContent).toMatch(/ · 900 ctx · fallback-recipe$/);
  });

  it("shows locally estimated effective throughput for an atomic response without usage", () => {
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message assistant";
    const content = document.createElement("div"); content.textContent = "a".repeat(400); article.append(content);
    actions.attach(article, content, "assistant", content.textContent, "2026-08-03T10:00:00.000Z");
    actions.setPerformance(content, {
      id: "usage-atomic", kind: "chat", status: "completed", routeId: "fast", recipeId: "qwen-ninfer", executionLane: "gpu",
      enqueuedAt: "2026-08-03T10:00:00.000Z", completedAt: "2026-08-03T10:00:02.000Z",
      ttftMs: 1_998, generationMs: 2, durationMs: 2_000,
    });

    const time = article.querySelector<HTMLTimeElement>("time")!;
    expect(time.textContent).toMatch(/ · 2s response · ~50 tok\/s · qwen-ninfer$/);
    expect(time.title).toContain("Response time after model load: 2s");
    expect(time.title).toContain("Estimated effective speed: ~50 tok/s");
    expect(time.title).toContain("Estimated output tokens: ~100");
    expect(time.title).not.toContain("Time to first token");
  });

  it("uses persisted model-ready timing for the estimated fallback", () => {
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend: vi.fn(), regenerate: vi.fn() });
    const article = document.createElement("article"); article.className = "message assistant";
    const content = document.createElement("div"); content.textContent = "Rendered text can differ"; article.append(content);
    actions.attach(article, content, "assistant", content.textContent, "2026-08-03T10:00:00.000Z");
    actions.setPerformance(content, {
      id: "usage-persisted", kind: "chat", status: "completed", routeId: "fast", modelId: "Qwen 3.6 27B NVFP4", executionLane: "gpu",
      enqueuedAt: "2026-08-03T09:59:00.000Z", completedAt: "2026-08-03T10:00:06.000Z", durationMs: 66_000, generationMs: 1,
      metadata: { responseDurationMs: 6_000, modelLoadMs: 60_000, outputDelivery: "atomic", estimatedCompletionTokens: 900 },
    });

    const time = article.querySelector<HTMLTimeElement>("time")!;
    expect(time.textContent).toMatch(/ · 6s response · ~150 tok\/s · Qwen 3\.6 27B NVFP4$/);
    expect(time.title).toContain("Model load: 60s");
  });

  it("places regenerate after copy on assistant messages and regenerates that article", () => {
    const regenerate = vi.fn();
    const actions = new MessageActions({ canEdit: () => true, onEditBlocked: vi.fn(), copyText: vi.fn(), resend: vi.fn(), regenerate });
    const article = document.createElement("article");
    const content = document.createElement("div"); content.textContent = "Answer"; article.append(content);
    actions.attach(article, content, "assistant", "Answer");

    const buttons = [...article.querySelectorAll<HTMLButtonElement>(".message-action")];
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Copy message", "Regenerate response"]);
    buttons[1]!.click();
    expect(regenerate).toHaveBeenCalledWith(article);
  });
});
