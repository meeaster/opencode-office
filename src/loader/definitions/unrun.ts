import { Effect } from "effect";

/**
 * The Effects one setup's context built, each until it first runs: what is left when the setup
 * finishes, it built and never ran, which typechecks and registers nothing.
 */
export class Unrun {
  private readonly pending = new Map<number, string>();
  private next = 0;

  /** `effect`, which a setup's context built and `what` describes, marked as run once it runs. */
  track<A, E, R>(what: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    const id = this.next++;

    this.pending.set(id, what);

    return Effect.suspend(() => {
      this.pending.delete(id);

      return effect;
    });
  }

  /** What was built and never ran, in the order it was built. */
  left(): Array<string> {
    return [...this.pending.values()];
  }

  /** An `add` to `handle`'s registry, with the entry's key where the handle gives one or the entry has a name. */
  static addition(handle: { readonly id: string; key?(entry: never): string }, value: unknown): string {
    const key = entryKey(handle, value);

    return `add to ${handle.id}${key === undefined ? "" : ` (${key})`}`;
  }
}

function entryKey(handle: { key?(entry: never): string }, value: unknown): string | undefined {
  // The value isn't decoded yet, so a key function can fail on it; then it names nothing.
  try {
    const key: unknown = typeof handle.key === "function" ? Reflect.apply(handle.key, handle, [value]) : undefined;

    if (typeof key === "string") {
      return key;
    }
  } catch {
    // Fall back to its name below.
  }

  return value instanceof Object && "name" in value && typeof value.name === "string" ? value.name : undefined;
}
