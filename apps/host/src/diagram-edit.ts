import { chatContentBlockSource, parseChatContent } from "@fitz/protocol";

/** Restrict an inline edit to the selected diagram, preserving surrounding prose. */
export function editDiagramText(text: string, blockId: string, from: string, to: string): string {
  if (!from || !to.trim() || to.length > 100_000 || /^\s*```/m.test(to)) throw new TypeError("Invalid diagram source");
  const block = parseChatContent(text).blocks.find(item => item.id === blockId && item.type === "diagram");
  if (!block) throw new TypeError("The diagram was not found in this message");
  const fenced = chatContentBlockSource(text, block);
  const opening = fenced.match(/^\s*```\s*mermaid[^\n]*\n/i);
  const closing = fenced.match(/\r?\n\s*```\s*$/);
  if (!opening || !closing) throw new TypeError("Wait for the diagram to finish before editing");
  const source = fenced.slice(opening[0].length, closing.index).trimEnd();
  if (source.replace(/\r\n?/g, "\n") !== from.replace(/\r\n?/g, "\n").trimEnd()) throw new TypeError("The diagram has changed; reopen it before editing");
  const replacement = opening[0].endsWith("\r\n") ? to.trimEnd().replace(/\r?\n/g, "\r\n") : to.trimEnd();
  return text.slice(0, block.start) + opening[0] + replacement + closing[0] + text.slice(block.end);
}
