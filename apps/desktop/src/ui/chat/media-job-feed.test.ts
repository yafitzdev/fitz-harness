// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MediaJobFeed } from "./media-job-feed.js";

function setup() {
  const messages = document.createElement("main");
  document.body.append(messages);
  const calls = {
    finishWork: vi.fn(),
    appendAssistant: vi.fn((text: string) => {
      const article = document.createElement("article");
      article.className = "message assistant";
      const content = document.createElement("div");
      content.className = "message-content";
      content.textContent = text;
      const actions = document.createElement("div");
      actions.className = "message-actions";
      article.append(content, actions);
      messages.append(article);
      return content;
    }),
    openArtifact: vi.fn(),
    downloadArtifact: vi.fn(async () => "C:\\Users\\test\\Downloads\\dog.png"),
    retry: vi.fn(async () => ({ id: "job-2", modality: "video" as const, status: "queued" })),
    editImage: vi.fn(async (_job: any, prompt: string) => ({
      id: "job-edit", routeId: "image", sessionId: "session-1", modality: "image" as const,
      status: "queued", params: { operation: "edit", prompt },
    })),
    animateImage: vi.fn(async (_job: any, prompt: string) => ({
      id: "job-animate", routeId: "video", sessionId: "session-1", modality: "video" as const,
      status: "queued", params: { operation: "animate", prompt },
    })),
    watch: vi.fn(),
    showStatus: vi.fn(),
    errorMessage: vi.fn((error: unknown) => String(error)),
  };
  return { feed: new MediaJobFeed({ messages, ...calls }), messages, calls };
}

beforeEach(() => document.body.replaceChildren());

describe("MediaJobFeed", () => {
  it("omits the image filename without losing the artifact used by Open and Download", async () => {
    const { feed, messages, calls } = setup();
    const artifact = { id: "image-result", name: "generated-image.png" };
    feed.render({ id: "image-job", modality: "image", status: "completed" }, undefined, artifact);
    expect(messages.textContent).not.toContain(artifact.name);
    const buttons = [...messages.querySelectorAll<HTMLButtonElement>(".progress-card-actions button")];
    expect(buttons.map(button => button.textContent)).toEqual(["Open", "Download", "Reload"]);
    buttons[0]!.click(); expect(calls.openArtifact).toHaveBeenCalledWith(artifact);
    buttons[1]!.click(); await vi.waitFor(() => expect(calls.downloadArtifact).toHaveBeenCalledWith(artifact));
  });
  it.each(["image", "video", "audio"] as const)("offers Reload beside Open and Download for completed %s requests", async modality => {
    const { feed, messages, calls } = setup();
    const job = { id: "original", sessionId: "session-1", routeId: "route", modality, status: "completed", params: { prompt: "same prompt", operation: "edit", refs: [{ artifactId: "source" }], seed: 42 } };
    feed.render(job, undefined, { id: "result", name: "result" });
    const row = messages.querySelector<HTMLElement>('[data-media-job-id="original"]')!;
    const actions = [...row.querySelectorAll<HTMLButtonElement>(".progress-card-actions button")];
    expect(actions.map(button => button.textContent)).toEqual(["Open", "Download", "Reload"]);
    const reload = actions[2]!;
    expect(reload.getAttribute("aria-label")).toBe(`Regenerate ${modality}`);
    reload.click();
    await vi.waitFor(() => expect(calls.watch).toHaveBeenCalledWith("job-2"));
    expect(calls.retry).toHaveBeenCalledWith(job);
    expect(reload.disabled).toBe(false);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(messages.querySelector('[data-media-job-id="original"]')).toBe(row);
    reload.click();
    await vi.waitFor(() => expect(calls.retry).toHaveBeenCalledTimes(2));
  });

  it("deduplicates Reload while pending across rerenders and recovers from failure", async () => {
    const { feed, messages, calls } = setup();
    let reject!: (error: Error) => void;
    calls.retry.mockImplementationOnce(() => new Promise((_resolve, rejected) => { reject = rejected; }));
    const job = { id: "source", modality: "image" as const, status: "completed" };
    const artifact = { id: "a", name: "a.png" };
    feed.render(job, undefined, artifact);
    const reload = () => messages.querySelector<HTMLButtonElement>('[data-media-retry="source"]')!;
    reload().click(); expect(reload().disabled).toBe(true);
    feed.render(job, undefined, artifact); expect(reload().disabled).toBe(true);
    await feed.regenerate("source"); expect(calls.retry).toHaveBeenCalledOnce();
    reject(new Error("retry failed"));
    await vi.waitFor(() => expect(reload().disabled).toBe(false));
    expect(calls.showStatus).toHaveBeenCalledWith("Error: retry failed", "error");
    reload().click();
    await vi.waitFor(() => expect(calls.watch).toHaveBeenCalledWith("job-2"));
  });

  it("does not offer Reload while a generation is still active", () => {
    const { feed, messages } = setup();
    feed.render({ id: "active", modality: "image", status: "progressing", progress: .5 });
    expect(messages.querySelector("[data-media-retry]")).toBeNull();
  });
  it("ignores a retry response after the conversation is reset", async () => {
    const { feed, messages, calls } = setup();
    let complete!: (job: { id: string; modality: "video"; status: string }) => void;
    calls.retry.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    feed.render({ id: "old-job", modality: "video", status: "failed" });
    const first = feed.regenerate("old-job");
    await feed.regenerate("old-job");
    expect(calls.retry).toHaveBeenCalledOnce();
    feed.reset();
    messages.replaceChildren();
    complete({ id: "new-job", modality: "video", status: "queued" });
    await first;
    expect(calls.watch).not.toHaveBeenCalled();
    expect(messages.children).toHaveLength(0);
  });

  it("shows engine preparation before media submission changes the queued status", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-loading", modality: "image", status: "queued", startupSteps: [
      { id: "weights-0", label: "Loading model weights", status: "running" },
    ] });
    expect(messages.querySelector(".progress-card-copy small")?.textContent).toBe("Loading model weights");
    expect(messages.querySelector('[data-step-id="weights-0"]')?.getAttribute("data-status")).toBe("running");
    expect(messages.querySelector(".progress-card-progress")).not.toBeNull();
  });

  it("restores media results beside their prompts rather than below every prompt", () => {
    const { feed, messages } = setup();
    const prompt = (id: string, createdAt: string) => {
      const article = document.createElement("article");
      article.id = id;
      article.className = "message user";
      const actions = document.createElement("div");
      actions.className = "message-actions";
      const time = document.createElement("time");
      time.className = "message-time";
      time.dateTime = createdAt;
      actions.append(time);
      article.append(actions);
      messages.append(article);
    };
    prompt("first-prompt", "2026-09-26T10:00:00.000Z");
    prompt("second-prompt", "2026-09-26T10:10:00.000Z");

    feed.render({ id: "first-job", modality: "image", status: "completed", enqueuedAt: "2026-09-26T10:01:00.000Z", completedAt: "2026-09-26T10:02:00.000Z" });
    feed.render({ id: "second-job", modality: "image", status: "completed", enqueuedAt: "2026-09-26T10:11:00.000Z", completedAt: "2026-09-26T10:12:00.000Z" });

    expect([...messages.children].map((child) => (child as HTMLElement).id || (child as HTMLElement).dataset.mediaRegenerateJobId)).toEqual([
      "first-prompt", "first-job", "second-prompt", "second-job",
    ]);
  });

  it("keeps progress in the normal chat and promotes completion in place", () => {
    const { feed, messages, calls } = setup();
    feed.render({ id: "job-1", modality: "video", status: "queued" });
    const creation = messages.querySelector<HTMLElement>(".media-job-notice")!;
    expect(creation.parentElement).toBe(messages);
    expect(messages.textContent).toContain("Video generation in progress");

    feed.render({ id: "job-1", modality: "video", status: "completed", completedAt: "now" }, undefined, { id: "artifact-1", name: "clip.mp4" });
    expect(calls.appendAssistant).toHaveBeenCalledWith("Here is your video!", "now");
    expect(messages.querySelector(".media-result-message .media-job-notice.completed")).not.toBeNull();
    expect(messages.querySelector<HTMLElement>(".media-result-message")?.dataset.mediaRegenerateJobId).toBe("job-1");
    expect(messages.querySelector<HTMLElement>(".media-result-message .media-job-notice")).toBe(creation);
    expect(messages.textContent).toContain("Video ready");
    expect(messages.textContent).toContain("clip.mp4");
    expect(calls.finishWork).toHaveBeenCalledWith("now");
  });

  it("regenerates a media answer through the durable media retry path", async () => {
    const { feed, calls } = setup();
    feed.render({ id: "job-1", modality: "video", status: "completed" }, undefined, { id: "artifact-1", name: "clip.mp4" });

    await feed.regenerate("job-1");

    expect(calls.retry).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" }));
    expect(calls.watch).toHaveBeenCalledWith("job-2");
  });

  it("promotes restored terminal failures outside agent work", () => {
    const { feed, calls, messages } = setup();
    feed.render({
      id: "job-1",
      modality: "image",
      status: "failed",
      params: { prompt: "a fox", size: "1024x1024", seed: 42 },
      enqueuedAt: "2026-08-09T06:35:57.783Z",
      completedAt: "2026-08-09T06:36:07.922Z",
    }, "GPU unavailable");
    expect(calls.finishWork).not.toHaveBeenCalled();
    expect(calls.appendAssistant).toHaveBeenCalledWith("I couldn't generate your image.", "2026-08-09T06:36:07.922Z");
    const row = messages.querySelector<HTMLElement>(".media-result-message .media-job-notice.failed")!;
    expect(row).not.toBeNull();
    expect(row.classList.contains("media-card")).toBe(true);
    expect(row.querySelector(".progress-card-actions .media-job-open")?.textContent).toBe("Retry");
    expect(row.querySelector(".media-job-specification")).not.toBeNull();
    expect([...row.querySelectorAll(":scope > .media-job-specification > .media-job-section")].map((section) => section.className)).toEqual([
      "media-job-section media-job-settings",
      "media-job-section media-job-prompts",
    ]);
    row.click();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(row.textContent).toContain("a fox");
    expect(row.textContent).toContain("1024x1024");
    expect(row.textContent).toContain("42");
  });

  it("restores terminal media as a normal conversation card", () => {
    const { feed, messages } = setup();
    const work = document.createElement("section");
    work.className = "work-summary";
    const details = document.createElement("div");
    details.className = "work-summary-details";
    const tool = document.createElement("div");
    tool.dataset.mediaJobId = "job-1";
    details.append(tool); work.append(details); messages.append(work, document.createElement("hr"));
    feed.render({ id: "job-1", modality: "video", status: "failed", params: { prompt: "dog" } }, "GPU unavailable");
    expect(messages.querySelector<HTMLElement>(".media-result-message")?.parentElement).toBe(messages);
  });

  it("retries terminal failures through the injected lifecycle", async () => {
    const { feed, messages, calls } = setup();
    feed.render({ id: "job-1", modality: "video", status: "failed" }, "GPU unavailable");
    const retry = messages.querySelector<HTMLButtonElement>(".media-job-open")!;
    retry.click();
    await vi.waitFor(() => expect(calls.retry).toHaveBeenCalledOnce());
    expect(calls.watch).toHaveBeenCalledWith("job-2");
    expect(messages.textContent).toContain("Video generation in progress");
  });

  it("does not unfold a terminal card when its action button is clicked", () => {
    const { feed, messages, calls } = setup();
    feed.render({ id: "job-1", modality: "video", status: "completed", params: { prompt: "dog" } }, undefined, { id: "artifact", name: "dog.mp4" });
    messages.querySelector<HTMLButtonElement>(".media-job-open")!.click();
    expect(calls.openArtifact).toHaveBeenCalledOnce();
    expect(messages.querySelector(".media-job-notice")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("offers a download action on every completed media card", async () => {
    const { feed, messages, calls } = setup();
    const media = [
      ["image", "artifact-image", "dog.png"],
      ["video", "artifact-video", "dog.mp4"],
      ["audio", "artifact-audio", "dog.mp3"],
    ] as const;
    for (const [modality, artifactId, name] of media) {
      feed.render({ id: `job-${modality}`, modality, status: "completed" }, undefined, { id: artifactId, name });
      const card = messages.querySelector<HTMLElement>(`[data-media-job-id='job-${modality}']`)!;
      const download = [...card.querySelectorAll<HTMLButtonElement>(".progress-card-actions .media-job-open")]
        .find((button) => button.textContent === "Download")!;
      expect(download).not.toBeNull();
      expect(download.getAttribute("aria-label")).toBe(`Download ${modality}`);
      download.click();
      await vi.waitFor(() => expect(calls.downloadArtifact).toHaveBeenCalledWith({ id: artifactId, name }));
    }
    expect(calls.showStatus).toHaveBeenCalledWith("Saved dog.png", "success");
    expect(calls.showStatus).toHaveBeenCalledWith("Saved dog.mp4", "success");
    expect(calls.showStatus).toHaveBeenCalledWith("Saved dog.mp3", "success");
  });

  it("edits a completed image inline and starts a chained media job", async () => {
    const { feed, messages, calls } = setup();
    const source = { id: "artifact-source", name: "dog.png" };
    feed.render({
      id: "job-source", routeId: "image", sessionId: "session-1", modality: "image", status: "completed",
      params: { prompt: "a dog swimming", size: "1024x1024" },
    }, undefined, source);

    const sourceCard = messages.querySelector<HTMLElement>("[data-media-job-id='job-source']")!;
    expect(sourceCard.querySelector<HTMLElement>(".media-job-specification")?.hidden).toBe(true);
    sourceCard.click();
    const prompt = messages.querySelector<HTMLTextAreaElement>("[name='editPrompt']")!;
    expect(prompt).not.toBeNull();
    expect(prompt.tagName).toBe("TEXTAREA");
    expect(prompt.getAttribute("rows")).toBe("1");
    expect(prompt.placeholder).toBe("Describe what should change");
    const editButton = messages.querySelector<HTMLButtonElement>(".media-job-edit-submit")!;
    expect(editButton.textContent).toBe("Edit");
    expect(editButton.classList.contains("media-job-open")).toBe(true);
    prompt.value = "change the dog";
    prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
    expect(calls.editImage).not.toHaveBeenCalled();
    prompt.value = "change the dog\nto a cat";
    prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await vi.waitFor(() => expect(calls.editImage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "job-source" }), "change the dog\nto a cat",
    ));
    expect(calls.watch).toHaveBeenCalledWith("job-edit");
    expect(messages.textContent).toContain("Image edit in progress");
    expect(sourceCard.getAttribute("aria-expanded")).toBe("false");
  });

  it("animates a completed image inline and starts a video job", async () => {
    const { feed, messages, calls } = setup();
    feed.render({
      id: "job-source", routeId: "image", sessionId: "session-1", modality: "image", status: "completed",
      params: { prompt: "a dog swimming" },
    }, undefined, { id: "artifact-source", name: "dog.png" });
    const sourceCard = messages.querySelector<HTMLElement>("[data-media-job-id='job-source']")!;
    sourceCard.click();
    const prompt = messages.querySelector<HTMLTextAreaElement>("[name='animationPrompt']")!;
    const button = messages.querySelector<HTMLButtonElement>(".media-job-animate-submit")!;
    expect(prompt.placeholder).toBe("Describe movement or camera motion");
    expect(button.textContent).toBe("Animate");
    expect(button.classList.contains("media-job-open")).toBe(true);
    prompt.value = "slow camera orbit";
    prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await vi.waitFor(() => expect(calls.animateImage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "job-source" }), "slow camera orbit",
    ));
    expect(calls.watch).toHaveBeenCalledWith("job-animate");
    expect(messages.textContent).toContain("Video animation in progress");
    expect(sourceCard.getAttribute("aria-expanded")).toBe("false");
  });

  it("places settings above the edit control inside expanded card details", () => {
    const { feed, messages } = setup();
    feed.render({
      id: "job-image", routeId: "image", modality: "image", status: "completed",
      execution: { recipeId: "qwen-image", recipeDisplayName: "Qwen Image 2.1", modelId: "qwen-image-2.1-int8", adapter: "comfyui" },
      params: { prompt: "a dog", size: "1024x1024", seed: 42, sampler: "euler", steps: 25, guidance: 1, negativePrompt: "" },
    }, undefined, { id: "artifact-image", name: "dog.png" });
    const card = messages.querySelector<HTMLElement>("[data-media-job-id='job-image']")!;
    expect(card.querySelector<HTMLElement>(".media-job-specification")?.hidden).toBe(true);
    card.click();
    const details = card.querySelector<HTMLElement>(".media-job-specification")!;
    const edit = details.querySelector<HTMLElement>(".media-job-edit")!;
    expect(details.hidden).toBe(false);
    expect(edit).not.toBeNull();
    const content = details.textContent ?? "";
    expect([...details.querySelectorAll(":scope > .media-job-section")].map((section) => section.className)).toEqual([
      "media-job-section media-job-settings",
      "media-job-section media-job-prompt-action media-job-edit",
      "media-job-section media-job-prompt-action media-job-animate",
      "media-job-section media-job-prompts",
    ]);
    expect(details.querySelector(".media-job-settings")?.getAttribute("aria-label")).toBe("Settings");
    expect(details.querySelector(".media-job-edit")?.getAttribute("aria-label")).toBe("Edit");
    expect(details.querySelector(".media-job-animate")?.getAttribute("aria-label")).toBe("Animate");
    expect(details.querySelector(".media-job-prompts")?.getAttribute("aria-label")).toBe("Prompt chain");
    expect(details.querySelector(".media-job-section > strong")).toBeNull();
    expect(content).toContain("Qwen Image 2.1");
    expect(content).toContain("qwen-image-2.1-int8");
    expect(content).toContain("1024x1024");
    expect(content).toContain("42");
    expect(content).toContain("euler");
    expect(content).toContain("25");
    expect(content).toContain("None");
    expect(content).not.toContain("Route defaults");
  });

  it("only offers inline editing for completed image artifacts", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-video", modality: "video", status: "completed" }, undefined, { id: "video", name: "clip.mp4" });
    expect(messages.querySelector("[name='editPrompt']")).toBeNull();
  });

  it("shows readable prompt lineage without exposing raw artifact references", () => {
    const { feed, messages } = setup();
    feed.render({
      id: "job-original", modality: "image", status: "completed", params: { prompt: "a dog swimming" },
    }, undefined, { id: "artifact-original", name: "dog.png" });
    feed.render({
      id: "job-edit", modality: "image", status: "completed",
      params: { operation: "edit", prompt: "change the dog to a cat", refs: [{ artifactId: "artifact-original" }] },
    }, undefined, { id: "artifact-edit", name: "cat.png" });

    const originalCard = messages.querySelector<HTMLElement>("[data-media-job-id='job-original']")!;
    const scrollIntoView = vi.fn();
    originalCard.scrollIntoView = scrollIntoView;
    const editedCard = messages.querySelector<HTMLElement>("[data-media-job-id='job-edit']")!;
    editedCard.click();
    expect(editedCard.textContent).toContain("Original");
    expect(editedCard.textContent).toContain("a dog swimming");
    expect(editedCard.textContent).toContain("Edit 1");
    expect(editedCard.textContent).toContain("change the dog to a cat");
    expect(editedCard.textContent).not.toContain("artifact-original");
    const originalPrompt = [...editedCard.querySelectorAll<HTMLButtonElement>(".media-job-prompt-link")]
      .find((button) => button.textContent === "a dog swimming")!;
    originalPrompt.click();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
    expect(document.activeElement).toBe(originalCard);
    expect(originalCard.classList.contains("jump-target")).toBe(true);
    expect(originalCard.getAttribute("aria-expanded")).toBe("true");
    expect(originalCard.querySelector<HTMLElement>(".media-job-specification")?.hidden).toBe(false);
    expect(editedCard.getAttribute("aria-expanded")).toBe("true");
  });

  it("renders a thin progress bar while a job is generating", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-1", modality: "video", status: "progressing", progress: 0.42 });
    const bar = messages.querySelector<HTMLElement>(".media-job-progress")!;
    expect(bar).not.toBeNull();
    expect(bar.parentElement?.classList.contains("progress-card")).toBe(true);
    expect(bar.classList.contains("progress-card-progress")).toBe(true);
    expect(bar.style.getPropertyValue("--progress")).toBe("42%");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(messages.textContent).toContain("Generating… 42%");

    // The bar disappears once the job reaches a terminal state.
    feed.render({ id: "job-1", modality: "video", status: "completed", progress: 1 });
    expect(messages.querySelector(".media-job-progress")).toBeNull();
  });

  it("keeps preparation indeterminate until real generation progress arrives", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-1", modality: "image", status: "started" });
    const bar = messages.querySelector<HTMLElement>(".media-job-progress")!;
    expect(bar.classList.contains("indeterminate")).toBe(true);
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-label")).toBe("Preparing model");

    feed.render({ id: "job-1", modality: "image", status: "progressing", progress: 0 });
    expect(messages.querySelector<HTMLElement>(".media-job-progress")!.style.getPropertyValue("--progress")).toBe("0%");
    expect(messages.textContent).toContain("Generating… 0%");
  });

  it("shows an indeterminate bar while a job is queued before progress arrives", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-1", modality: "video", status: "queued" });
    const bar = messages.querySelector<HTMLElement>(".media-job-progress")!;
    expect(bar).not.toBeNull();
    expect(bar.style.getPropertyValue("--progress")).toBe("");
    expect(bar.classList.contains("indeterminate")).toBe(true);
    expect(messages.textContent).not.toContain("Generating…");
  });

  it("scrolls a bottom card into view when it is expanded", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-1", modality: "video", status: "completed", params: { prompt: "dog", size: "1280x720" } }, undefined, { id: "artifact", name: "dog.mp4" });
    const row = messages.querySelector<HTMLElement>(".media-job-notice")!;
    Object.defineProperties(messages, { scrollHeight: { get: () => 1_000 }, clientHeight: { get: () => 400 } });
    // The card sits at the bottom of the chat; expanding it pushes its bottom
    // edge 300px past the visible viewport bottom (600).
    row.getBoundingClientRect = () => ({ top: 300, bottom: 900, height: 600, left: 0, right: 600, x: 0, y: 300, width: 600, toJSON: () => ({}) }) as DOMRect;
    messages.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600, left: 0, right: 800, x: 0, y: 0, width: 800, toJSON: () => ({}) }) as DOMRect;

    row.click();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(messages.scrollTop).toBe(300); // 900 - 600
  });

  it("does not scroll when the expanded card is already fully visible", () => {
    const { feed, messages } = setup();
    feed.render({ id: "job-1", modality: "video", status: "completed", params: { prompt: "dog" } }, undefined, { id: "artifact", name: "dog.mp4" });
    const row = messages.querySelector<HTMLElement>(".media-job-notice")!;
    Object.defineProperties(messages, { scrollHeight: { get: () => 1_000 }, clientHeight: { get: () => 400 } });
    messages.scrollTop = 120; // reviewing mid-chat, not at the bottom
    row.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 600, x: 0, y: 100, width: 600, toJSON: () => ({}) }) as DOMRect;
    messages.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600, left: 0, right: 800, x: 0, y: 0, width: 800, toJSON: () => ({}) }) as DOMRect;

    row.click();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(messages.scrollTop).toBe(120); // left untouched
  });
});
