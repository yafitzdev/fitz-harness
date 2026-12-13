// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const shell = read("../../renderer/styles.css");
const css = [...shell.matchAll(/@import\s+"([^"]+)"/g)].map(match => read(`../../renderer/${match[1]}`)).join("\n")
  + shell.replace(/@import\s+"[^"]+";/g, "");
let styles: HTMLStyleElement;
function familyOf(element: Element): string {
  const family = getComputedStyle(element).fontFamily;
  // Happy DOM leaves font:inherit as the literal keyword; Chromium resolves it.
  return family === "inherit" && element.parentElement ? familyOf(element.parentElement) : family;
}
beforeEach(() => {
  styles = document.createElement("style"); styles.textContent = css; document.head.append(styles);
  document.documentElement.dataset.design = "design-2";
  document.body.innerHTML = `
    <aside class="sidebar"><div class="sidebar-brand">Fitz</div><button class="nav-action">New chat</button>
      <label class="sidebar-design">Design<select><option>Design 2</option></select></label></aside>
    <header class="workspace-header"><strong>Chat title</strong></header>
    <article class="message user"><div class="message-body">User message</div></article>
    <article class="message assistant"><div class="message-body markdown"><p>Assistant response</p>
      <div class="markdown-code"><header>typescript<button>Copy</button></header><pre><code>const x = 1;</code></pre></div>
      <button class="chat-artifact-card"><span class="chat-artifact-copy"><strong>Report</strong></span></button>
    </div></article>
    <article class="message commentary"><div class="message-body">Working</div></article>
    <div class="reasoning-content">Reasoning</div>
    <textarea id="prompt">Prompt</textarea><input class="create-project-name" value="Project">
    <button class="media-job-prompt-link">Image edit prompt</button>
    <span class="recipe-card-label">Playbook label</span>
    <div class="tool-policy"><strong>Tool label</strong></div>
    <div class="admin-safety-detail"><strong>Safety label</strong></div>
    <div class="diagnostic-row"><span>Diagnostic label</span></div>
    <pre class="inspector-source"><code>source code</code></pre>
  `;
});
afterEach(() => { styles.remove(); document.body.replaceChildren(); document.documentElement.removeAttribute("data-design"); });

describe("Design 2 interface font consistency", () => {
  it("uses the same computed font sizes and line spacing as Original", () => {
    const selectors = [".message.user .message-body", ".message.assistant .message-body", ".message.commentary .message-body",
      ".reasoning-content", "#prompt", ".nav-action", ".recipe-card-label", ".media-job-prompt-link", ".markdown-code code"];
    const scale = () => selectors.map(selector => {
      const style = getComputedStyle(document.querySelector(selector)!);
      return { selector, size: style.fontSize, lineHeight: style.lineHeight };
    });
    const light = scale();
    expect(light.find(value => value.selector === ".message.assistant .message-body")).toMatchObject({ size: "15px", lineHeight: "26px" });
    document.documentElement.dataset.design = "original";
    expect(scale()).toEqual(light);
  });
  it("applies the same reading family to navigation, messages, forms, activity and labels", () => {
    const family = getComputedStyle(document.documentElement).fontFamily;
    expect(family).toContain("Georgia");
    for (const selector of [".sidebar-brand", ".nav-action", ".sidebar-design select", ".workspace-header strong",
      ".message.user .message-body", ".message.assistant .message-body", ".message.commentary .message-body",
      ".reasoning-content", "#prompt", ".create-project-name", ".media-job-prompt-link", ".recipe-card-label",
      ".tool-policy strong", ".admin-safety-detail strong", ".diagnostic-row span", ".markdown-code header", ".chat-artifact-copy strong"])
      expect(familyOf(document.querySelector(selector)!), selector).toBe(family);
  });
  it("retains monospace code and restores the Original font on switching back", () => {
    for (const selector of [".markdown-code code", ".inspector-source"])
      expect(getComputedStyle(document.querySelector(selector)!).fontFamily, selector).toContain("monospace");
    document.documentElement.dataset.design = "original";
    expect(getComputedStyle(document.documentElement).fontFamily).toContain("sans-serif");
    expect(getComputedStyle(document.querySelector(".message.assistant .message-body")!).fontFamily).toContain("sans-serif");
    expect(getComputedStyle(document.querySelector(".media-job-prompt-link")!).fontFamily).toBe('Consolas, "Cascadia Mono", monospace');
    expect(getComputedStyle(document.querySelector(".recipe-card-label")!).fontFamily).toBe('"Cascadia Mono", Consolas, monospace');
  });
});
