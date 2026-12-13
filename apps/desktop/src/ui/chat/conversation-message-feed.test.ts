// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationMessageFeed } from "./conversation-message-feed.js";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

function setup(active = false) {
  const messages = document.createElement("main");
  const activity = { finishWork: vi.fn(), appendCommentary: vi.fn((node: HTMLElement) => messages.append(node)) };
  const actions = { attach: vi.fn(), setAttachments: vi.fn() };
  const openAttachment = vi.fn();
  const loadAttachmentPreview = vi.fn(async () => "data:image/png;base64,AAAA");
  const feed = new ConversationMessageFeed({ messages, activity, actions, runActive: () => active, projectRoot: () => "C:\\work", openAttachment, loadAttachmentPreview });
  return { feed, messages, activity, actions, openAttachment, loadAttachmentPreview };
}

beforeEach(() => document.body.replaceChildren());

describe("ConversationMessageFeed", () => {
  it.each(["original", "design-2"])("shows an unframed image thumbnail in %s while keeping file tiles framed", design => {
    const shell = read("../../renderer/styles.css");
    const css = [...shell.matchAll(/@import\s+"([^"]+)"/g)].map(match => read(`../../renderer/${match[1]}`)).join("\n")
      + shell.replace(/@import\s+"[^"]+";/g, "");
    const style = document.createElement("style"); style.textContent = css;
    document.head.append(style); document.documentElement.dataset.design = design;
    try {
      const { feed, messages } = setup(); document.body.append(messages);
      feed.append("user", "prompt", undefined, [
        { id: "image", name: "image.png", mimeType: "image/png", kind: "image" },
        { id: "file", name: "notes.txt", mimeType: "text/plain", kind: "file" },
      ]);
      const thumbnail = getComputedStyle(messages.querySelector(".message-attachment.image")!);
      expect(thumbnail.padding).toBe("0px");
      expect(thumbnail.borderTopWidth).toBe("0px");
      expect(thumbnail.backgroundColor).toBe("transparent");
      // Happy DOM does not resolve variables inside the border shorthand;
      // verify that non-image tiles retain their enclosing padding instead.
      expect(getComputedStyle(messages.querySelector(".message-attachment.file")!).padding).toBe("5px");
    } finally { style.remove(); document.documentElement.removeAttribute("data-design"); }
  });
  it("renders actionable user messages and clears landing content", () => {
    const { feed, messages, activity, actions } = setup();
    const landing = document.createElement("div");
    landing.className = "landing";
    messages.append(landing);
    feed.append("user", "hello", "now");
    expect(messages.querySelector(".landing")).toBeNull();
    expect(messages.textContent).toBe("hello");
    expect(actions.attach).toHaveBeenCalledOnce();
    expect(activity.finishWork).toHaveBeenCalledWith("now", "next-message");
  });

  it("shows a submitted user turn without a sending state", () => {
    const { feed, messages } = setup();
    const body = feed.append("user", "start the engine");
    const article = body.closest<HTMLElement>("article.message.user")!;
    expect(article.textContent).toContain("start the engine");
    expect(article.dataset.submissionState).toBeUndefined();
    expect(messages.querySelector('[role="status"]')).toBeNull();
  });

  it("renders sent attachments as clickable image and file tiles", async () => {
    const { feed, messages, openAttachment, loadAttachmentPreview } = setup();
    const image = { id: "image-1", name: "shot.png", mimeType: "image/png", kind: "image" };
    const file = { id: "file-1", name: "notes.txt", mimeType: "text/plain", kind: "text" };
    feed.append("user", "analyse this", undefined, [image, file]);
    await vi.waitFor(() => expect(messages.querySelector<HTMLImageElement>(".message-attachment img")?.src).toContain("data:image/png"));
    expect(messages.querySelectorAll(".message-attachment")).toHaveLength(2);
    expect(messages.querySelector(".message-attachment.image .message-attachment-name")).toBeNull();
    expect(messages.querySelector(".message-attachment.image")?.getAttribute("aria-label")).toBe("Open attachment shot.png");
    expect(messages.querySelector<HTMLImageElement>(".message-attachment.image img")?.alt).toBe("shot.png");
    expect(messages.textContent).not.toContain("shot.png");
    expect(messages.textContent).toContain("notes.txt");
    expect(loadAttachmentPreview).toHaveBeenCalledWith(image);
    (messages.querySelector(".message-attachment") as HTMLButtonElement).click();
    expect(openAttachment).toHaveBeenCalledWith(image);
  });

  it("restores legacy reference thumbnails on the nearest earlier media prompt", async () => {
    const { feed, messages, actions, loadAttachmentPreview } = setup();
    const earlier = feed.append("user", "/image first", "2026-09-26T10:00:00.000Z", [], { id: "first" }).closest("article")!;
    const current = feed.append("user", "/image edit this", "2026-09-26T10:05:00.000Z", [], { id: "current" }).closest("article")!;
    for (const article of [earlier, current]) {
      const time = document.createElement("time");
      time.className = "message-time";
      time.dateTime = article === earlier ? "2026-09-26T10:00:00.000Z" : "2026-09-26T10:05:00.000Z";
      const actionsRow = document.createElement("div");
      actionsRow.className = "message-actions";
      actionsRow.append(time);
      article.append(actionsRow);
    }
    const references = [
      { id: "ref-1", name: "one.png", mimeType: "image/png", kind: "image" },
      { id: "ref-2", name: "two.png", mimeType: "image/png", kind: "image" },
    ];

    expect(feed.restoreLegacyMediaReferences("image", "2026-09-26T10:06:00.000Z", references)).toBe(true);
    await vi.waitFor(() => expect(current.querySelectorAll(".message-attachment img")).toHaveLength(2));
    expect(earlier.querySelector(".message-attachments")).toBeNull();
    expect(actions.setAttachments).toHaveBeenCalledWith(current, references);
    expect(loadAttachmentPreview).toHaveBeenCalledTimes(2);
    expect(messages.querySelectorAll(".message-attachment")).toHaveLength(2);
    expect(feed.restoreLegacyMediaReferences("image", "2026-09-26T10:07:00.000Z", references)).toBe(false);
  });

  it("does not attach old job references to a different or already-complete prompt", () => {
    const { feed } = setup();
    const refs = [{ id: "ref", name: "photo.png", mimeType: "image/png", kind: "image" }];
    const article = feed.append("user", "/image existing", "2026-09-26T10:00:00.000Z", refs, { id: "existing" }).closest("article")!;
    const time = document.createElement("time");
    time.className = "message-time";
    time.dateTime = "2026-09-26T10:00:00.000Z";
    const actions = document.createElement("div");
    actions.className = "message-actions";
    actions.append(time);
    article.append(actions);

    expect(feed.restoreLegacyMediaReferences("image", "2026-09-26T10:01:00.000Z", refs)).toBe(false);
    expect(feed.restoreLegacyMediaReferences("video", "2026-09-26T10:01:00.000Z", refs)).toBe(false);
    expect(feed.restoreLegacyMediaReferences("image", "2026-09-26T11:01:00.000Z", refs)).toBe(false);
    expect(article.querySelectorAll(".message-attachment")).toHaveLength(1);
  });

  it("does not count the idle gap before a later user message as agent work", () => {
    const { feed, activity } = setup();
    feed.append("user", "follow up", "2026-08-09T06:35:43.888Z");
    expect(activity.finishWork).toHaveBeenCalledWith("2026-08-09T06:35:43.888Z", "next-message");
  });

  it("uses a final assistant timestamp as the completed-work boundary", () => {
    const { feed, activity } = setup();
    feed.append("assistant", "done", "2026-08-09T06:35:47.809Z");
    expect(activity.finishWork).toHaveBeenCalledWith("2026-08-09T06:35:47.809Z", "completed");
  });

  it("appends asynchronous peer results without closing unrelated restored work", () => {
    const { feed, messages, activity, actions } = setup();
    feed.appendDetached("assistant", "media failed", "2026-08-09T06:36:07.922Z");
    expect(messages.textContent).toBe("media failed");
    expect(actions.attach).toHaveBeenCalledOnce();
    expect(activity.finishWork).not.toHaveBeenCalled();
  });

  it("routes commentary through the activity timeline", () => {
    const { feed, activity } = setup(true);
    const body = feed.appendCommentary("**Checking**", "then");
    expect(body.textContent).toBe("Checking");
    expect(activity.appendCommentary).toHaveBeenCalledWith(body.parentElement, "then");
  });

  it("summarizes created and edited files relative to the project", () => {
    const { feed, messages } = setup();
    feed.appendChangeSummary([{ path: "C:\\work\\new.ts", action: "created" }, { path: "C:\\work\\old.ts", action: "edited" }]);
    expect(messages.textContent).toContain("2 files: 1 created, 1 edited");
    expect(messages.textContent).toContain("new.ts");
    expect(messages.textContent).not.toContain("C:\\work");
  });

  it("renders long failures as accessible plain-text alerts", () => {
    const { feed, messages, actions } = setup();
    const failure = `Request failed: ${"unbroken".repeat(80)}`;
    const body = feed.append("system", failure);
    const article = body.closest("article");
    expect(article?.getAttribute("role")).toBe("alert");
    expect(article?.getAttribute("aria-live")).toBe("polite");
    expect(body.textContent).toBe(failure);
    expect(body.classList.contains("markdown")).toBe(false);
    expect(actions.attach).not.toHaveBeenCalled();
    expect(messages.textContent).toContain("Request failed");
  });
});
