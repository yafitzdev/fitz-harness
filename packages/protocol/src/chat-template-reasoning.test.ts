import { describe, expect, it } from "vitest";
import { detectChatTemplateReasoningControls } from "./chat-template-reasoning.js";

describe("chat template reasoning controls", () => {
  it("detects Qwen controls and derives its declared effort values", () => {
    const template = `
      {% if enable_thinking is undefined or enable_thinking is true %}
      {% set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
      {% if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}{% endif %}
      {% if preserve_thinking is undefined or preserve_thinking is true %}{% endif %}`;
    expect(detectChatTemplateReasoningControls(template)).toEqual({
      effort: { field: "reasoning_effort", values: { light: "low", normal: "medium", high: "xhigh" } },
      enabled: "enable_thinking",
      preserve: "preserve_thinking",
    });
  });

  it("does not invent an effort scale when the template does not declare one", () => {
    expect(detectChatTemplateReasoningControls("{{ reasoning_effort }}")).toBeUndefined();
  });

  it("does nothing for unknown fields and ignores comments", () => {
    expect(detectChatTemplateReasoningControls("{# enable_thinking #} {{ custom_depth }}")).toBeUndefined();
  });

  it("ignores convention names that only appear as string content", () => {
    expect(detectChatTemplateReasoningControls('{{ "reasoning_effort" }}')).toBeUndefined();
  });

  it("omits an ambiguous partial effort enum while keeping exact switches", () => {
    expect(detectChatTemplateReasoningControls("{% if reasoning_effort in ('low', 'high') %}{% endif %}{% if thinking_enabled %}{% endif %}"))
      .toEqual({ enabled: "thinking_enabled" });
  });
});
