import type { ComposerSubmission, PastedAttachment } from "./composer.js";

export interface ComposerDraft extends ComposerSubmission { attachments: PastedAttachment[] }
export interface ComposerDraftStore {
  read(scope: string): Promise<ComposerDraft | undefined>;
  write(scope: string, draft: ComposerDraft): Promise<void>;
  move(from: string, to: string, draft: ComposerDraft): Promise<void>;
}

/** Local unsent data has one durable owner. IndexedDB retains File/Blob bytes;
 * object URLs and DOM nodes are never persisted. */
export class IndexedComposerDraftStore implements ComposerDraftStore {
  #database: Promise<IDBDatabase> | undefined;
  #open(): Promise<IDBDatabase> {
    return this.#database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("fitz-composer-drafts", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { this.#database = undefined; reject(request.error); };
    });
  }
  async read(scope: string): Promise<ComposerDraft | undefined> {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("drafts", "readonly");
      const request = transaction.objectStore("drafts").get(scope);
      transaction.oncomplete = () => resolve(request.result as ComposerDraft | undefined);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
  async write(scope: string, draft: ComposerDraft): Promise<void> { await this.#save(undefined, scope, draft); }
  async move(from: string, to: string, draft: ComposerDraft): Promise<void> { await this.#save(from, to, draft); }
  async #save(from: string | undefined, to: string, draft: ComposerDraft): Promise<void> {
    const db = await this.#open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("drafts", "readwrite", { durability: "strict" });
      const store = transaction.objectStore("drafts");
      if (from && from !== to) store.delete(from);
      if (!draft.content && !draft.mediaCommand && !draft.references?.length && !draft.attachments.length) store.delete(to);
      else store.put(draft, to);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
}
