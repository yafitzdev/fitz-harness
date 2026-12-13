import { describe, expect, it } from "vitest";
import { HostRequestError, parseHostError } from "../../client-error.js";
import { isActiveRunConflict, isTerminalRunSubmissionError } from "./run-submission-error.js";

describe("isTerminalRunSubmissionError", () => {
  it("retries lost responses and an unreachable or slow host", () => {
    // These are the messages Electron's IPC bridge surfaces from host-client.ts.
    expect(isTerminalRunSubmissionError(new Error("Error invoking remote method 'fitz:request': HostRequestError: The host did not respond to /api/v1/agent/runs within 30000 ms"))).toBe(false);
    expect(isTerminalRunSubmissionError(new Error("Error invoking remote method 'fitz:request': HostRequestError: The Fitz host could not be reached for /api/v1/agent/runs"))).toBe(false);
  });

  it("retries back-pressure and a host that is restarting", () => {
    expect(isTerminalRunSubmissionError(parseHostError({ error: "The agent request queue is at capacity" }, 429))).toBe(false);
    expect(isTerminalRunSubmissionError(parseHostError({ error: "The agent runtime is shutting down" }, 503))).toBe(false);
  });

  it("recognises a refusal because the chat already has a reply running", () => {
    const conflict = parseHostError({ error: { code: "resource_busy", message: "This chat already has a reply in progress", retryable: true }, activeRunId: "run-1" }, 409);
    expect(isTerminalRunSubmissionError(conflict)).toBe(true);
    expect(isActiveRunConflict(conflict)).toBe(true);
    expect(isActiveRunConflict(parseHostError({ error: { code: "resource_busy", message: "Request identity is already in use", retryable: true } }, 409))).toBe(false);
  });

  it("stops on definite refusals", () => {
    expect(isTerminalRunSubmissionError(parseHostError({ error: "The persisted replacement already has an active run" }, 400))).toBe(true);
    expect(isTerminalRunSubmissionError(parseHostError({ error: "Session access denied" }, 403))).toBe(true);
    expect(isTerminalRunSubmissionError(new HostRequestError({ code: "internal_error", message: "version mismatch", retryable: false }, 426))).toBe(true);
  });
});
