import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { ensureWslReady } from "./ensure-wsl-ready.mjs";
import {
  acquireDevSession,
  stopLegacyDevSessions,
  terminateProcessTree,
  waitForPortAvailable,
} from "./dev-session.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv.includes("--fake") ? "fake" : "ninfer";
const web = process.argv.includes("--web");
const desktop = process.argv.includes("--desktop");
if (web && desktop) throw new Error("Choose either --web or --desktop");
const port = parsePort(process.env.FITZ_PORT ?? "8787");
const dataRoot = resolve(process.env.FITZ_DATA_ROOT ?? join(root, "data"));

const devSession = await acquireDevSession({ lockPath: join(dataRoot, "dev-session.lock"), workspaceRoot: root, port });
try {
  await stopLegacyDevSessions(root);
  await waitForPortAvailable(port);
  await buildPackages();
  await ensureWslReady(process.env.FITZ_LLM_ROOT ?? "\\\\wsl.localhost\\wsl-inference\\llm");
  startDevelopmentProcesses(mode, devSession);
} catch (error) {
  devSession.release();
  throw error;
}

function parsePort(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535 || String(parsed) !== value) {
    throw new Error(`Invalid FITZ_PORT: ${value}`);
  }
  return parsed;
}

function startDevelopmentProcesses(engineMode, session) {
  // Workspace packages are imported through their built dist entry points.
  // Keep those outputs current, then make the host watcher observe them too;
  // otherwise a source-host reload can retain an older package API in memory.
  const compiler = spawn(
    process.execPath,
    [join(root, "node_modules", "typescript", "lib", "tsc.js"), "-b", "--watch", "--preserveWatchOutput"],
    { cwd: root, stdio: "inherit" },
  );
  const host = spawn(
    process.execPath,
    [
      join(root, "node_modules", "tsx", "dist", "cli.mjs"),
      "watch",
      "--include",
      join(root, "packages", "*", "dist", "**", "*.js"),
      join(root, "apps", "host", "src", "server.ts"),
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        FITZ_ENGINE_MODE: engineMode,
        FITZ_DEV_SESSION_TOKEN: session.token,
        ...(web ? { FITZ_WEB_UI_ROOT: join(root, "apps", "desktop", "dist") } : {}),
        // One repo-contained dev data root for everything: sessions, pi packages, logs, cache.
        FITZ_DATA_ROOT: dataRoot,
      },
    },
  );
  if (web) console.info(`Fitz web UI: http://127.0.0.1:${port}/`);
  let desktopProcess;
  let stopping = false;
  let settlingDesktop = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (desktopProcess?.pid && desktopProcess.exitCode === null) terminateProcessTree(desktopProcess.pid);
    if (compiler.pid) terminateProcessTree(compiler.pid);
    if (host.pid) terminateProcessTree(host.pid);
    session.release();
  };
  const stopAfterDesktop = async (code) => {
    if (stopping || settlingDesktop) return;
    settlingDesktop = true;
    // Electron finishes its own model-unload-on-quit handler before exiting.
    // Let the host close its resources before terminating the dev watchers.
    try {
      const response = await fetch(`http://127.0.0.1:${port}/__fitz/dev/shutdown`, {
        method: "POST",
        headers: { authorization: `Bearer ${session.token}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (response.status === 202) await waitForPortAvailable(port, 10_000).catch(() => undefined);
    } catch { /* The host may already have exited. */ }
    stop();
    process.exitCode = code ?? 1;
  };
  const onSignal = () => { if (desktop) void stopAfterDesktop(0); else stop(); };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const failed = () => {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    stop();
  };
  compiler.once("error", failed);
  host.once("error", failed);
  const exited = (code, signal) => {
    if (stopping) return;
    failed();
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  };
  compiler.once("exit", exited);
  host.once("exit", exited);
  if (desktop) {
    void (async () => {
      const deadline = Date.now() + 30_000;
      while (!stopping && Date.now() < deadline) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
          if (response.ok && (await response.json()).status === "ok") break;
        } catch { /* Host is still starting. */ }
        await delay(250);
      }
      if (stopping) return;
      if (Date.now() >= deadline) throw new Error(`Fitz host did not become ready on port ${port}`);
      const desktopRoot = join(root, "apps", "desktop");
      const electron = createRequire(join(desktopRoot, "package.json"))("electron");
      desktopProcess = spawn(electron, [".", `--host-port=${port}`], { cwd: desktopRoot, stdio: "inherit" });
      console.info("Fitz Desktop is opening. Close the app to stop the development host.");
      desktopProcess.once("error", (error) => { console.error("Could not open Fitz Desktop:", error); void stopAfterDesktop(1); });
      desktopProcess.once("exit", (code) => { void stopAfterDesktop(code); });
    })().catch((error) => { console.error("Could not open Fitz Desktop:", error); void stopAfterDesktop(1); });
  }
}

// Workspace packages resolve to built dist, so build first: a stale dist is the #1 cause
// of dev-time "does not provide an export named ..." / "module not found" failures.
async function buildPackages() {
  await new Promise((resolveBuild, reject) => {
    const invocation = packageManagerInvocation(["--recursive", "--if-present", "run", "build"]);
    const child = spawn(
      invocation.command,
      invocation.args,
      { cwd: root, stdio: "inherit" },
    );
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolveBuild();
      else reject(new Error(`workspace build failed with exit code ${code}`));
    });
  });
}

function packageManagerInvocation(args) {
  // pnpm exposes the exact JS entry point to lifecycle scripts. Reusing it
  // avoids Windows .cmd/shell quoting and keeps the configured pnpm version.
  if (process.env.npm_execpath) {
    return { command: process.execPath, args: [process.env.npm_execpath, ...args] };
  }
  if (process.platform === "win32") {
    return {
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", `pnpm ${args.join(" ")}`],
    };
  }
  return { command: "pnpm", args };
}
