import { describe, expect, it, vi } from "vitest";
import { readRuntimeChatTemplate } from "./runtime-chat-template.js";

describe("runtime chat template", () => {
  it("prefers a standalone Jinja template", () => {
    const read = vi.fn((_target, path: string) => path.endsWith("chat_template.jinja") ? "{{ enable_thinking }}" : undefined);
    expect(readRuntimeChatTemplate({ distribution: "test" }, "/models/a", read)).toBe("{{ enable_thinking }}");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads a default template from tokenizer_config.json", () => {
    const read = vi.fn((_target, path: string) => path.endsWith("tokenizer_config.json")
      ? JSON.stringify({ chat_template: [{ name: "tool_use", template: "tools" }, { name: "default", template: "{{ reasoning_effort }}" }] })
      : undefined);
    expect(readRuntimeChatTemplate({ distribution: "test" }, "/models/a", read)).toBe("{{ reasoning_effort }}");
  });

  it("returns undefined for missing or malformed metadata", () => {
    expect(readRuntimeChatTemplate({ distribution: "test" }, "/models/a", (_target, path) => path.endsWith("tokenizer_config.json") ? "not json" : undefined)).toBeUndefined();
    expect(readRuntimeChatTemplate({ distribution: "test" }, "/models/a", () => undefined)).toBeUndefined();
  });
});
