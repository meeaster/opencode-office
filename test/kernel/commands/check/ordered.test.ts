import { expect, test } from "bun:test";
import { Cause, Deferred, Effect, Exit, Fiber, Ref } from "effect";

import { inOrder } from "../../../../src/commands/check/ordered.ts";
import type { Emit } from "../../../../src/commands/check/ordered.ts";
import { run, runExit } from "../../../support/effect.ts";

const logged = Effect.gen(function* () {
  const log = yield* Ref.make<ReadonlyArray<string>>([]);

  return { log, say: (emit: Emit, line: string) => emit(Ref.update(log, lines => [...lines, line])) };
});

test("a later step's output waits for the steps before it, while the first unfinished step's comes as it does", async () => {
  const lines = await run(Effect.gen(function* () {
    const { log, say } = yield* logged;
    const started = yield* Deferred.make<void>();
    const later = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();

    const running = yield* Effect.forkChild(inOrder([
      emit => Effect.gen(function* () {
        yield* say(emit, "a1");
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        yield* say(emit, "a2");
      }),
      emit => Effect.andThen(say(emit, "b"), Deferred.succeed(later, undefined)),
    ], 2));

    yield* Deferred.await(started);
    yield* Deferred.await(later);
    const meanwhile = yield* Ref.get(log);

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(running);

    return { meanwhile, after: yield* Ref.get(log) };
  }));

  expect(lines).toEqual({ meanwhile: ["a1"], after: ["a1", "a2", "b"] });
});

test("a failed step fails the run after its output and the earlier steps', with the first failure in step order", async () => {
  const { exit, lines } = await run(Effect.gen(function* () {
    const { log, say } = yield* logged;
    const secondDone = yield* Deferred.make<void>();
    const thirdDone = yield* Deferred.make<void>();

    const exit = yield* Effect.exit(inOrder<string, never>([
      emit => Effect.andThen(Deferred.await(secondDone), say(emit, "a")),
      emit => say(emit, "b").pipe(Effect.andThen(Deferred.await(thirdDone)), Effect.andThen(Effect.fail("the second step failed")), Effect.ensuring(Deferred.succeed(secondDone, undefined))),
      emit => say(emit, "c").pipe(Effect.andThen(Effect.fail("the third step failed")), Effect.ensuring(Deferred.succeed(thirdDone, undefined))),
    ], 3));

    return { exit, lines: yield* Ref.get(log) };
  }));

  expect(exit).toEqual(Exit.fail("the second step failed"));
  expect(lines).toEqual(["a", "b"]);
});

test("a step that dies ends the run after the earlier steps' output, and the later steps print nothing", async () => {
  const exit = await runExit(Effect.gen(function* () {
    const { log, say } = yield* logged;

    yield* inOrder([
      emit => say(emit, "a"),
      () => Effect.die(new Error("a bug")),
      emit => say(emit, "c"),
    ], 1).pipe(Effect.ensuring(Effect.flatMap(Ref.get(log), lines => Effect.sync(() => expect(lines).toEqual(["a"])))));
  }));

  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
});
