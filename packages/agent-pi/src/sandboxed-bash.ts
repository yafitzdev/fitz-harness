/**
 * Pi's native `bash` tool, backed by Fitz's containment boundary.
 *
 * Pi continues to own the public tool contract, output handling, truncation,
 * and error formatting. Fitz supplies only the execution operation so every
 * command still passes through the host's policy hook and OS sandbox.
 */

import {
  createBashToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

/** The result of running one shell command through the containment wrapper. */
export interface SandboxedBashResult {
  /** Process exit code (0 on success). */
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Whether the command actually executed inside the OS-level container. */
  contained: boolean;
}

/** Host-side runner: spawns the command through the containment wrapper. */
export type SandboxedBashExecutor = (input: {
  command: string;
  timeout?: number;
  signal?: AbortSignal;
}) => Promise<SandboxedBashResult>;

/** Exploratory commands must not be able to hold an agent run indefinitely. */
export const DEFAULT_AGENT_BASH_TIMEOUT_SECONDS = 15;

/**
 * Creates Pi's native bash definition with Fitz's sandbox as its process backend.
 * There is one model-visible `bash` tool and one implementation of its contract.
 */
export function createSandboxedBashTool(cwd: string, executor: SandboxedBashExecutor): ToolDefinition {
  const operations: BashOperations = {
    exec: async (command, _cwd, options) => {
      const outcome = await executor({
        command,
        timeout: options.timeout ?? DEFAULT_AGENT_BASH_TIMEOUT_SECONDS,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (outcome.stdout) options.onData(Buffer.from(outcome.stdout));
      if (outcome.stderr) options.onData(Buffer.from(outcome.stderr));
      return { exitCode: outcome.exitCode };
    },
  };
  // Pi's generic ToolDefinition defaults are invariant under exact optional
  // property types; the runtime registry intentionally erases tool-specific
  // render state after the native definition is constructed.
  return createBashToolDefinition(cwd, { operations, exposeSessionEnvironment: false }) as unknown as ToolDefinition;
}
