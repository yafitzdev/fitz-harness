# OpenGhost chat drawings

Copied from [ANDRETRIPOL/OpenGhost](https://github.com/ANDRETRIPOL/OpenGhost),
v1.3.0, for the user's personal, non-commercial Fitz Harness.

Copyright (c) 2026 Andrew. The full original terms are in [LICENSE.openghost](LICENSE.openghost).
The rendering source is MIT licensed; the copied appearance and animations retain the
upstream non-commercial restriction. This is not the official OpenGhost application.

`diagram.js`, `file-kinds.js`, `glyphs.js`, and `i18n.js` are adapted as ES modules rather
than browser globals. Fitz supplies theme fonts, manages renderer disposal, and persists
the editor's `diagram-edit` events through its own chat API. `drawings.css` preserves
the original drawing/editor styles, with the Markdown wrapper scoped to `.chat-openghost`.
The adjoining `chat-drawings.css` maps their variables into Fitz's theme system.

The drawing format guide is adapted from upstream `chat.js` in
`packages/agent-pi/src/drawing-guide.ts`. The generic HTML preview sandbox is unchanged.

Run `node scripts/preview-chat-drawings.mjs` from the repository root for a localhost
preview of charts, metrics, an editable flowchart, nutrition, and an inline diagram picture.
