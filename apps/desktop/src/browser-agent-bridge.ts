import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { BrowserAgentContext } from "@fitz/protocol";
import type { InAppBrowserController, InAppBrowserInspectionAction } from "./in-app-browser-main.js";

/** Loopback-only capability bridge between the host process and Electron's
 * isolated browser WebContents. Tokens are per-window and never persisted. */
export class BrowserAgentBridge {
  #server: Server | undefined;
  #port = 0;
  readonly #controllers = new Map<string, InAppBrowserController>();

  async start(): Promise<void> {
    if (this.#server) return;
    const server = createServer((request, response) => void this.#handle(request, response));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("Browser bridge did not bind a TCP port"); }
    this.#server = server;
    this.#port = address.port;
  }

  register(controller: InAppBrowserController): string {
    const token = randomBytes(32).toString("hex");
    this.#controllers.set(token, controller);
    return token;
  }

  unregister(token: string): void { this.#controllers.delete(token); }

  context(token: string): BrowserAgentContext | undefined {
    const page = this.#controllers.get(token)?.context();
    if (!page || !this.#port) return undefined;
    return { endpoint: `http://127.0.0.1:${this.#port}/browser`, token, ...page };
  }

  close(): void {
    this.#controllers.clear();
    this.#server?.close();
    this.#server = undefined;
    this.#port = 0;
  }

  async #handle(request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse): Promise<void> {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    try {
      if (request.method !== "POST") return send(response, 405, { error: "Method not allowed" });
      const url = new URL(request.url ?? "", "http://127.0.0.1");
      if (url.pathname !== "/browser") return send(response, 404, { error: "Not found" });
      const token = request.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
      const controller = token ? this.#controllers.get(token) : undefined;
      if (!controller) return send(response, 401, { error: "Browser capability is unavailable" });
      const action = url.searchParams.get("action");
      if (!isInspectionAction(action)) return send(response, 400, { error: "Unknown browser action" });
      const inspection = await controller.inspect(action);
      if (!inspection) return send(response, 409, { error: "No browser page is currently visible" });
      return send(response, 200, inspection);
    } catch (error) {
      return send(response, 500, { error: error instanceof Error ? error.message : "Browser inspection failed" });
    }
  }
}

function isInspectionAction(value: unknown): value is InAppBrowserInspectionAction { return value === "snapshot" || value === "screenshot"; }
function send(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
