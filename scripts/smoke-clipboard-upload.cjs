// Run after `pnpm --filter @fitz/desktop build` with Electron, not Node:
// pnpm --filter @fitz/desktop exec electron ../../scripts/smoke-clipboard-upload.cjs
// Isolated hidden window: never imports main.ts, starts a host, or loads models.
const { app, BrowserWindow, ipcMain } = require("electron");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, join } = require("node:path");
const { pathToFileURL } = require("node:url");

const dataRoot = mkdtempSync(join(tmpdir(), "fitz-clipboard-smoke-"));
app.setPath("userData", dataRoot);
let exitCode = 1;
const deadline = setTimeout(() => {
  console.error("Clipboard upload smoke test timed out");
  app.exit(1);
}, 20_000);
app.on("will-quit", () => clearTimeout(deadline));
app.on("quit", () => {
  try { rmSync(dataRoot, { recursive: true, force: true }); } catch { /* Windows may retain a Chromium cache lock briefly. */ }
});

app.whenReady().then(async () => {
  const { artifactUploadSource } = await import(pathToFileURL(resolve(__dirname, "../apps/desktop/dist/artifact-upload-main.js")).href);
  let uploads = 0;
  ipcMain.handle("fitz:upload-artifact", (_event, payload) => {
    assert.equal(payload.path, undefined, "Memory-backed images must not require a disk path");
    assert.equal(payload.file, undefined, "DOM Files must not cross IPC");
    const source = artifactUploadSource(payload);
    try {
      assert.equal(source.sessionId, "clipboard-smoke");
      assert.equal(source.mimeType, "image/png");
      assert.equal(source.size, 5);
      assert.deepEqual([...source.body], [0, 127, 128, 254, 255]);
      assert.equal(source.name, uploads++ === 0 ? "memory image.png" : "attachment.png");
      return { status: 201, body: JSON.stringify({ data: { id: `artifact-${uploads}` } }) };
    } finally { source.dispose(); }
  });
  const window = new BrowserWindow({ show: false, webPreferences: {
    preload: resolve(__dirname, "../apps/desktop/dist/preload.cjs"),
    contextIsolation: true, nodeIntegration: false, sandbox: true,
  } });
  await window.loadURL("data:text/html;charset=utf-8,<title>Isolated clipboard upload regression</title>");
  const result = await window.webContents.executeJavaScript(`(async () => {
    const bytes = new Uint8Array([0, 127, 128, 254, 255]);
    const replies = [];
    for (const name of ["memory image.png", ""]) {
      const file = new File([bytes], name, { type: "image/png" });
      replies.push(await window.fitz.uploadArtifact({ sessionId: "clipboard-smoke", file }));
    }
    return replies;
  })()`);
  assert.equal(uploads, 2);
  assert.deepEqual(result.map(reply => JSON.parse(reply.body).data.id), ["artifact-1", "artifact-2"]);
  console.log("FITZ_CLIPBOARD_UPLOAD_SMOKE_OK: real sandboxed preload + IPC + binary upload source");
  exitCode = 0;
}).catch(error => console.error(error)).finally(() => {
  clearTimeout(deadline);
  app.exit(exitCode);
});
