/**
 * A deterministic round-robin queue across owners, with FIFO ordering inside
 * each priority band. When a priority function is supplied, the highest
 * priority eligible item wins globally; equal-priority owners remain fair and
 * equal-priority items remain FIFO. This lets committed work outrank
 * speculative work without allowing one owner to monopolize a lane.
 */
export class OwnerFairQueue<T> {
  readonly #buckets = new Map<string, T[]>();
  readonly #owners: string[] = [];
  #lastServedOwner: string | undefined;

  constructor(
    readonly ownerOf: (item: T) => string,
    readonly priorityOf: (item: T) => number = () => 0,
  ) {}

  get length(): number {
    let total = 0;
    for (const bucket of this.#buckets.values()) total += bucket.length;
    return total;
  }

  enqueue(item: T): void {
    const owner = this.#owner(item);
    const existing = this.#buckets.get(owner);
    if (existing) {
      const priority = this.priorityOf(item);
      const index = existing.findIndex((candidate) => this.priorityOf(candidate) < priority);
      if (index < 0) existing.push(item);
      else existing.splice(index, 0, item);
      return;
    }
    this.#buckets.set(owner, [item]);
    // If the last owner served queued more work before newcomers arrived, put
    // every newcomer ahead of that owner's next turn. Inserting immediately
    // before the last-served owner preserves arrival order among newcomers.
    const lastServedIndex = this.#lastServedOwner === undefined
      ? -1
      : this.#owners.indexOf(this.#lastServedOwner);
    if (lastServedIndex >= 0 && owner !== this.#lastServedOwner) {
      this.#owners.splice(lastServedIndex, 0, owner);
    } else {
      this.#owners.push(owner);
    }
  }

  dequeue(): T | undefined {
    return this.dequeueWhere(() => true);
  }

  /** Dequeue the next fair item whose owner is currently eligible. Owners
   * that cannot run yet retain their place in the round-robin order. */
  dequeueWhere(predicate: (item: T) => boolean): T | undefined {
    let selectedOwner: string | undefined;
    let selectedIndex = -1;
    let selectedPriority = Number.NEGATIVE_INFINITY;
    for (const owner of this.#owners) {
      const bucket = this.#buckets.get(owner);
      if (!bucket || bucket.length === 0) throw new Error(`Fair queue bucket disappeared: ${owner}`);
      const index = bucket.findIndex(predicate);
      if (index < 0) continue;
      const candidate = bucket[index];
      if (candidate === undefined) continue;
      const priority = this.priorityOf(candidate);
      // The owner array is already in round-robin order, so retaining the first
      // equal-priority owner preserves the previous fairness behavior.
      if (selectedOwner === undefined || priority > selectedPriority) {
        selectedOwner = owner;
        selectedIndex = index;
        selectedPriority = priority;
      }
    }
    if (selectedOwner === undefined) return undefined;
    const ownerIndex = this.#owners.indexOf(selectedOwner);
    if (ownerIndex < 0) throw new Error(`Fair queue owner disappeared: ${selectedOwner}`);
    this.#owners.splice(ownerIndex, 1);
    const bucket = this.#buckets.get(selectedOwner);
    if (!bucket) throw new Error(`Fair queue bucket disappeared: ${selectedOwner}`);
    const [item] = bucket.splice(selectedIndex, 1);
    this.#lastServedOwner = selectedOwner;
    if (bucket.length > 0) this.#owners.push(selectedOwner);
    else this.#buckets.delete(selectedOwner);
    return item;
  }

  remove(item: T): boolean {
    const owner = this.#owner(item);
    const bucket = this.#buckets.get(owner);
    if (!bucket) return false;
    const index = bucket.indexOf(item);
    if (index < 0) return false;
    bucket.splice(index, 1);
    if (bucket.length === 0) {
      this.#buckets.delete(owner);
      const ownerIndex = this.#owners.indexOf(owner);
      if (ownerIndex >= 0) this.#owners.splice(ownerIndex, 1);
    }
    return true;
  }

  values(): T[] {
    const buckets = new Map(
      [...this.#buckets.entries()].map(([owner, items]) => [owner, [...items]]),
    );
    const owners = [...this.#owners];
    const result: T[] = [];
    while (owners.length > 0) {
      let selectedOwner: string | undefined;
      let selectedIndex = -1;
      let selectedPriority = Number.NEGATIVE_INFINITY;
      for (const owner of owners) {
        const bucket = buckets.get(owner);
        if (!bucket || bucket.length === 0) throw new Error(`Fair queue snapshot bucket disappeared: ${owner}`);
        const item = bucket[0];
        if (item === undefined) continue;
        const priority = this.priorityOf(item);
        if (selectedOwner === undefined || priority > selectedPriority) {
          selectedOwner = owner;
          selectedIndex = 0;
          selectedPriority = priority;
        }
      }
      if (selectedOwner === undefined) break;
      const ownerIndex = owners.indexOf(selectedOwner);
      owners.splice(ownerIndex, 1);
      const bucket = buckets.get(selectedOwner)!;
      const item = bucket.splice(selectedIndex, 1)[0];
      if (item === undefined) throw new Error(`Fair queue snapshot bucket disappeared: ${selectedOwner}`);
      result.push(item);
      if (bucket.length > 0) owners.push(selectedOwner);
    }
    return result;
  }

  #owner(item: T): string {
    const owner = this.ownerOf(item).trim();
    if (!owner) throw new TypeError("Fair queue owner must not be empty");
    return owner;
  }
}
