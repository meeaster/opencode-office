import { Deferred, Effect, Ref, Semaphore } from "effect";

/** Hands a step's output to the runner, which performs it in the steps' order. */
export type Emit = (output: Effect.Effect<void>) => Effect.Effect<void>;

/** One step's output, held until the steps before it are done and then performed as it comes, and when the step is done. */
function lane<E>() {
  return Effect.gen(function* () {
    const lock = yield* Semaphore.make(1);
    const state = yield* Ref.make<{ open: boolean; held: ReadonlyArray<Effect.Effect<void>> }>({ open: false, held: [] });
    const done = yield* Deferred.make<void, E>();

    const emit: Emit = output => lock.withPermit(Effect.flatMap(Ref.get(state), ({ open }) => open ? output : Ref.update(state, ({ held }) => ({ open, held: [...held, output] }))));

    const open = lock.withPermit(Effect.gen(function* () {
      for (const output of (yield* Ref.get(state)).held) {
        yield* output;
      }

      yield* Ref.set(state, { open: true, held: [] });
    }));

    return { emit, open, done };
  });
}

/**
 * Runs `steps`, at most `concurrency` at a time, each emitting through its own `Emit`, so that their
 * output comes in the steps' order: the first unfinished step's as it comes, a later step's once
 * every step before it is done. A step that fails fails the run after its output and that of the
 * steps before it; the later steps are interrupted and their output dropped.
 */
export function inOrder<E, R>(steps: ReadonlyArray<(emit: Emit) => Effect.Effect<void, E, R>>, concurrency: number): Effect.Effect<void, E, R> {
  return Effect.scoped(Effect.gen(function* () {
    const lanes = yield* Effect.forEach(steps, step => Effect.map(lane<E>(), output => ({ ...output, step })));

    yield* Effect.forEach(lanes, ({ step, emit, done }) => Effect.flatMap(Effect.exit(step(emit)), exit => Deferred.done(done, exit)), { concurrency, discard: true }).pipe(Effect.forkScoped);

    for (const { open, done } of lanes) {
      yield* open;
      yield* Deferred.await(done);
    }
  }));
}
