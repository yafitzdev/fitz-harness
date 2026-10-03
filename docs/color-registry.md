# Color registry

`apps/desktop/src/ui/theme/tokens.css` owns the app's colors and color scheme.
Component CSS consumes its semantic roles or neutral scale. JavaScript consumes
computed CSS through `ui/theme/runtime.ts`; it must not maintain another palette.
The sidebar's Design selector switches palettes immediately. Original remains dark;
Design 2 is Claude-inspired paper and ink in `ui/theme/design-2.css`, not a second
copy of component styles. Its background (`#f8f8f6`) and prompt fill (`#eeeeec`)
are sampled from the supplied reference, with muted near-black (`#242422`) text.
Design 2 uses one serif family throughout the interface: navigation, controls,
prompts, activity, labels, diagrams and responses. Both designs share all font sizes
and line spacing, including responses at 15px/26px. Code, source views and structured tool payloads
retain monospace for readability. Anthropic Serif and Tiempos are optional local
fonts; this Windows machine falls back to Georgia. Original retains its sans-serif
interface and existing monospace label/prompt-preview fonts. No proprietary font files are bundled, no font downloads occur,
and the screenshot alone cannot prove the exact family. A licensed original font
can be installed locally for a closer match.

## Design selection

`ui/theme/designs.ts` owns stable IDs, labels and palette stylesheet names.
The preference is device-local (`fitz.appearance.design` in localStorage), restored
by a small head script before CSS paints, and synchronized across same-origin
windows. Unknown IDs or unavailable storage fall back to Original. Switching still
works if saving fails, with a visible warning. It makes no inference/host requests.

Both palettes are loaded with the shell; switching sets `data-design` on the root,
without a page reload or waiting for CSS downloads. Shared semantic roles resolve
against the selected inputs. Native surfaces, diagrams and HTML previews use the
existing computed-theme update pipeline; external content retains its own design.

To customize Design 2, edit its scoped input block. To add a design, register its
stable ID/label/stylesheet, scope its overrides to `:root[data-design="<id>"]`, and
add its stylesheet to the shell's imports. The build copies registered palettes;
regression checks require every catalog entry to be imported and packaged. Palette
overrides must use existing shared roles. Light designs must also set ink-based
overlays, readable links/status/syntax colors, and contrasting action labels.

## Ownership

- Primary actions use `--accent` and `--accent-text`, including send and hosting
  confirmation. Label contrast belongs to the role, not hardcoded white.
- Overlays, borders, hover surfaces, muted text and scrollbar colors derive from
  `--overlay-color`. A light design can override this input independently of text.
- Links, charts, blue hover and soft-blue shades derive from `--brand-blue`.
- Video/success and audio/warning share their existing color sources. Semantic
  aliases stay separate so a future design can deliberately distinguish them.
- Shadows derive from `--shadow-color`; mask coverage uses `--mask-opaque`.
  Neither should become light just because the text becomes dark.
- Diagram roles derive from app surfaces/text/borders. Mermaid receives computed
  opaque hex colors using its [custom base theme](https://mermaid.js.org/config/theming).
  Initialize/render operations are serialized because Mermaid configuration is
  global. Theme directives cannot replace the app-owned theme variables; explicit
  author-supplied node styling remains diagram content.
- HTML preview scrollbars and controls use the registry's `--color-scheme`.
  External web pages and PDFs retain their own document/viewer design; the app
  does not recolor third-party content.
- Native startup resolves only the unconditional root palette. Conditional
  selectors and media rules cannot accidentally override startup colors.
  The renderer publishes validated opaque colors before window readiness and
  when root attributes or linked CSS change. Existing browser surfaces, diagrams,
  and marked HTML previews follow those updates. This does not change OS themes.

## Consolidation

Before this cleanup the register contained 77 literal color occurrences (72
distinct color/alpha values), representing 42 distinct RGB inputs. It now has
37 literal occurrences and 37 RGB inputs after the exact/derived cleanup. The
subsequent 8% consolidation reduces Original to **21 literal RGB inputs**, with no
component changes or independent rgba color literals. Hover shades, opacity
variants and duplicate sources no longer need independent color edits. Design 2
uses its own light inputs and is deliberately not constrained to Original's 8%
clustering budget.

The 8% metric is normalized Euclidean distance in encoded sRGB:
`100 × sqrt(ΔR² + ΔG² + ΔB²) / (255 × sqrt(3))`. Black-to-white is 100%.
This is an explicit engineering tolerance, not a perceptual ΔE or contrast score.
Opacity is kept separate and unchanged. Complete-link clusters require every
original pair to be at most 8% apart; no transitive chain can drift beyond the
budget. The widest merged cluster is 7.843%. Pure black/white utility endpoints
remain exact for masks, shadows and overlay mixing.
This is conservative complete-link grouping, not a claim of a mathematically
minimum palette across every possible regrouping.

Clusters use existing anchors: workspace background for dark surfaces, body text
for bright text, grey-850/700/600/450 for nearby neutral roles, brand blue for
syntax titles, warning orange for syntax numbers, and palette coral for syntax
tags/error tints. Surface hierarchy now primarily comes from opacity, overlays,
borders and elevation. Native startup backgrounds deliberately follow the same
workspace anchor instead of maintaining nearly identical dark shades.

Semantic roles are not redundant colors. Retain separate names for text, surfaces,
errors, links, selections and media even when they currently share an input.
The shared register includes typography, sizes, layers and diagram roles;
its token count should not be mistaken for that many independent colors.

Further reduction beyond these clusters would exceed this complete-link budget
or sacrifice utility endpoints. It should be an explicit visual-design choice:

- The neutral ramp has several independently tuned text and border levels.
  Generating it from fewer anchors is possible but requires contrast/layout QA.
- Background, sidebar, browser and floating surfaces now share one hue; further
  flattening would mean removing their opacity/elevation distinctions too.
- Danger foreground, soft foreground, strong background and tint currently use
  independently tuned hues. Deriving these from one red would change their look.
- Syntax roles remain distinct names, but near-matching comment/title/number/tag
  hues now reuse neutral, accent and status inputs. The remaining hues stay apart.

## Regression checks

`ui/theme/registry.test.ts` rejects component color literals and forced color
schemes, checks alias cycles/missing references, and verifies stylesheet imports.
`ui/theme/design-selector.test.ts` covers persistence, fallback, storage denial,
cross-window synchronization and listener cleanup. Registry tests also verify the
scoped palette overrides and pre-paint bootstrap ordering. `ui/theme/design-2.test.ts`
checks reference colors, typography roles, offline fonts, 4.5:1 foreground contrast,
and Original's unchanged defaults.
`ui/theme/font-consistency.test.ts` checks navigation, form controls, both message
roles, activity, artifact labels and prompt previews against the shared font,
while preserving monospace code and Original's typography on switching back.
`theme-token.test.ts` checks startup scoping and native message validation.
`ui/theme/runtime.test.ts` covers computed mix conversion, native synchronization,
diagram configuration, preview schemes and observer cleanup.
`ui/theme/consolidation.test.ts` preserves the pre-consolidation reference palette
and checks every changed input, original pair, alpha, utility endpoint and count.

Run `pnpm exec vitest run apps/desktop/src/ui/theme apps/desktop/src/theme-token.test.ts`
and `pnpm --filter @fitz/desktop build` after registry changes. CSS color-mix
resolution and actual diagram rendering also need Chromium verification; DOM
test shims do not implement the full CSS color engine.
