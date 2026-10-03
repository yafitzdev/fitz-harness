import { createRequire } from "node:module";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";

const require = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const { build } = require("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, ".cache", "chat-drawings-preview");
await mkdir(output, { recursive: true });
await build({ stdin: { contents: String.raw`
import { setMarkdown, configureChatContentRuntime, refreshDiagramThemes } from './apps/desktop/src/markdown.ts';
configureChatContentRuntime({openReference: () => {}});
const examples = [
 ['Charts and metrics', '## Model training\n\nLearning curves and the numbers that matter.\n\n\x60\x60\x60mermaid\nxychart-beta\ntitle Loss over training\nx-axis [0, 20, 40, 60, 80, 100]\ny-axis Loss\nline "Healthy" [4, 2.2, 1.3, 0.7, 0.4, 0.2]\nline "Stalled" [4, 3.8, 3.7, 3.6, 3.5, 3.4]\n\x60\x60\x60\n\n\x60\x60\x60mermaid\nmetrics\nLoss | 0.2 | -95% good\nSteps | 100\nTokens | 2400 | 1000, 1800, 2400\n\x60\x60\x60'],
 ['Editable process', '\x60\x60\x60mermaid\nflowchart LR\nA["**Question**<br/>Read the request"] --> B["**Research**<br/>Gather evidence"]\nB --> C{"Enough evidence?"}\nC -->|yes| D["**Answer**<br/>Show the result"]\nC -->|no| B\n\x60\x60\x60'],
 ['Nutrition', '\x60\x60\x60mermaid\nnutrition\ntitle Today against the goal\nCalories | 1850 kcal | of 2200\nProtein | 132 g | of 150\nFat | 61 g | of 70\nCarbs | 188 g | of 240\nBreakfast: oatmeal and berries | 420 kcal | P 18 · F 12 · C 58\nLunch: chicken and rice | 650 kcal | P 48 · F 18 · C 74\nDinner: salmon and broccoli | 540 kcal | P 44 · F 22 · C 38\n\x60\x60\x60'],
 ['Diagram image', '![Diagram picture](data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="500" height="100"><rect width="500" height="100" fill="#191919"/><rect x="25" y="25" width="170" height="50" rx="8" fill="#243248"/><rect x="305" y="25" width="170" height="50" rx="8" fill="#243248"/><path d="M195 50h110m-12-7 12 7-12 7" stroke="#6bb2ff" fill="none"/><text x="110" y="56" fill="white" text-anchor="middle" font-family="sans-serif">Diagram picture</text><text x="390" y="56" fill="white" text-anchor="middle" font-family="sans-serif">Inline in chat</text></svg>') + ')']
];
for (const [name, source] of examples) {
 const section = document.createElement('article'); section.className = 'message assistant';
 const label = document.createElement('p'); label.className = 'preview-label'; label.textContent = name;
 const body = document.createElement('div'); body.className = 'message-body markdown';
 section.append(label, body); document.querySelector('main').append(section); setMarkdown(body, source);
}
document.querySelector('#theme').onclick = () => {
 const light = document.documentElement.dataset.design !== 'design-2';
 document.documentElement.dataset.design = light ? 'design-2' : 'original'; refreshDiagramThemes();
};
`, resolveDir: root, sourcefile: "graphics-preview.ts", loader: "ts" }, outfile: join(output, "preview.js"), bundle: true, platform: "browser", format: "esm" });

const html = `<!doctype html><html data-design="original"><head><meta charset="utf-8"><link rel="stylesheet" href="/ui/theme/tokens.css"><link rel="stylesheet" href="/ui/theme/design-2.css"><link rel="stylesheet" href="/ui/chat/chat-content.css"><link rel="stylesheet" href="/ui/graphics/chat-drawings.css"><style>body{margin:0;background:var(--chat-panel-surface);color:var(--text);font:15px/26px var(--font-ui)}main{width:min(760px,90vw);margin:40px auto}.message{padding:20px 0 35px;border-bottom:1px solid var(--border)}.preview-label{font-size:12px;color:var(--subtle)}button{cursor:pointer}#theme{position:fixed;right:20px;top:15px;background:var(--floating-surface);color:var(--text);border:1px solid var(--border);padding:8px;border-radius:8px}.markdown h2{font-size:20px}.markdown p{margin:0 0 16px}</style></head><body><button id="theme">Switch theme</button><main><h1>Fitz chat graphics</h1><p>Hover charts for details. Open a diagram editor to change its data or source.</p></main><script type="module" src="/preview.js"></script></body></html>`;
const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (pathname === "/") { response.setHeader("Content-Type", "text/html; charset=utf-8"); response.end(html); return; }
    let path;
    if (pathname === "/preview.js") path = join(output, "preview.js");
    else if (pathname.startsWith("/ui/") && pathname.endsWith(".css")) {
      path = resolve(root, "apps/desktop/src", pathname.slice(1));
      const allowed = join(root, "apps", "desktop", "src", "ui") + sep;
      if (!path.startsWith(allowed)) throw new Error("Invalid path");
    } else { response.writeHead(404); response.end(); return; }
    response.setHeader("Content-Type", path.endsWith(".css") ? "text/css" : "text/javascript");
    response.end(await readFile(path));
  } catch { response.writeHead(404); response.end(); }
});
server.listen(8796, "127.0.0.1", () => process.stdout.write("Graphics preview: http://127.0.0.1:8796/\n"));
process.on("SIGINT", () => server.close());
