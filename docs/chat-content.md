# Chat content documents

Every durable text message keeps its canonical source in `content.text` and a versioned block index in
`content.document`. The block index is an ordered `ChatContentDocument`; its ranges point into the
canonical text instead of copying response bodies. Older transcript rows remain valid because the
desktop derives the same document from `content.text` when the index is missing or invalid.

Version 1 recognizes these block types:

| Block | Source form | Desktop presentation |
| --- | --- | --- |
| `markdown` | prose, lists, quotes, links | formatted prose |
| `code` | fenced code | highlighted source with copy action |
| `diff` | `diff` or `patch` fence | highlighted patch |
| `table` | GFM pipe table | bounded, horizontally scrollable table |
| `diagram` | `mermaid` fence | live OpenGhost drawing with an inline editor; Mermaid SVG fallback |
| `math` | `$$` block | KaTeX MathML |
| `image` | standalone Markdown image | inline image |
| `media` | standalone audio or video link | native player |
| `file` | standalone local or `artifact://` link | file card that opens the Inspector |
| `interactive` | standalone HTML link | preview card that opens the sandboxed Inspector |

Content blocks and artifacts have different jobs. A content block owns message order and
presentation. An artifact owns durable bytes, MIME classification, integrity metadata, access
control, and lifetime. Image, media, file, and interactive blocks can reference an artifact without
embedding its bytes in the transcript.

Every chat owns a durable scratch workspace under the Fitz data directory. Project chats keep the
project root as their code working directory and use the session workspace for chat-owned output;
the Inspector resolves files from both. Standalone chats use the session workspace as their working
directory. The scratch workspace stays attached across app restarts without appearing as a sidebar
project.

Live output and session replay use the same parser and renderer. Block IDs derive from the source
offset at which a block begins. The desktop reconciles those IDs while deltas arrive, so completed
code, media, table, diagram, and math nodes remain mounted while the final block changes. This keeps
playback state, selection, and rendered diagrams stable during streaming.

Chat drawings use the bundled OpenGhost renderer, including its drawing styles, animations,
hover details, and visual/source editor. Besides standard diagram forms such as flowcharts and
sequences, it handles charts, metrics, nutrition, recipes, routes, plans, wireframes, and other
specialized drawings. Drawing fences contain data; the model does not supply executable JavaScript.
The Fitz system prompt includes the supported syntax. During streaming, existing drawing nodes
stay mounted while their data changes. Designs apply their fonts and light/dark treatment to drawings.

Inline edits to completed assistant diagrams persist through
`PATCH /api/v1/sessions/:sessionId/diagrams`. The host checks chat ownership, message identity,
the selected block, and its previous source. It preserves the original answer in
`content.diagramOriginalText`, retains the latest 20 `diagramRevisions`, and rebuilds the block
index. Edits survive session replay. Editing waits until the active response finishes.

Rich rendering is progressive. Unsupported drawing syntax uses Mermaid in strict mode; its generated
SVG is filtered for scripts, event handlers, and JavaScript links. A failed diagram or equation exposes
its source. Missing media offers an open-source action. A picture of a diagram is an ordinary inline
image and works independently of the drawing engine.

The `interactive` content type remains an HTML preview card in the Inspector. Its iframe sandbox
does not permit scripts, so arbitrary JavaScript charts or simulations in those HTML files cannot
run there. Built-in chat drawings supply their own trusted renderer and interactive controls.
Unknown content continues to render as ordinary Markdown.

The copied renderer and helper source retain OpenGhost's MIT notice. Its visual design and animations
retain the upstream non-commercial terms in
`apps/desktop/src/ui/graphics/openghost/LICENSE.openghost`. This copy is for personal, non-commercial
Fitz use and is not the official OpenGhost application.
