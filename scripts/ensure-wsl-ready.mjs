import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Wake the WSL distribution backing a UNC model registry before the host
 * tries to create registry directories through \\wsl.localhost. */
export async function ensureWslReady(llmRoot, { platform = process.platform, run = runWsl } = {}) {
  if (platform !== "win32") return;
  const parts = llmRoot.split("\\").filter(Boolean);
  if (!["wsl.localhost", "wsl$"].includes(parts[0]?.toLowerCase()) || !parts[1]) return;
  const distribution = parts[1];
  const start = () => run(["-d", distribution, "--", "true"]);
  console.info(`Starting WSL distribution ${distribution}...`);
  try { await start(); }
  catch (originalError) {
    // An orphan idle VM can retain the distribution's VHDX even though WSL
    // reports the distribution stopped. Never reset an active WSL workload.
    let running;
    try { running = await run(["--list", "--running", "--quiet"]); }
    catch { throw originalError; }
    if (running.stdout.replaceAll("\0", "").replaceAll("\ufeff", "").trim()) throw originalError;
    console.info("Resetting idle WSL service and retrying...");
    await run(["--shutdown"]);
    await start();
  }
}

async function runWsl(args) {
  return execFileAsync("wsl.exe", args, { encoding: "utf16le", timeout: 30_000, windowsHide: true });
}
