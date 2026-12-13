import type { MediaJobSummary } from "./media-job-tracker.js";

/** Keep an action's identity across a lost HTTP response so retrying cannot
 * enqueue the same expensive generation twice. A successful action retires it. */
export class MediaActionClient {
  readonly #requests = new Map<string, { id: string; pending?: Promise<MediaJobSummary> }>();

  constructor(private readonly api: (path: string, method: string, body: unknown) => Promise<Record<string, any>>) {}

  submit(path: string, body: Record<string, unknown> = {}): Promise<MediaJobSummary> {
    const key = JSON.stringify([path, body]);
    const request = this.#requests.get(key) ?? { id: crypto.randomUUID() };
    if (request.pending) return request.pending;
    this.#requests.set(key, request);
    const pending = this.api(path, "POST", { ...body, clientRequestId: request.id }).then((response) => {
      const job = response.data as MediaJobSummary;
      if (!job?.id) throw new Error("The host did not return a media job id");
      this.#requests.delete(key);
      return job;
    }).finally(() => { delete request.pending; });
    request.pending = pending;
    return pending;
  }
}
