import { Effect } from "effect";
import { divertStdout } from "../../src/command-stdout.ts";
import { dispatchGathered, packageHelp } from "../../src/direct-commands.ts";
import { unitMise, unitProject } from "./typed-unit.ts";

type Reader = { dir: string };

const selected = (dir: string) => unitProject(dir).pipe(Effect.provide(unitMise(dir)));

export const commandHelp = Effect.fn("directCommands.commandHelp")(function* ({ dir }: Reader) {
  const { gather } = yield* Effect.acquireUseRelease(divertStdout, () => selected(dir), restore => restore);
  return packageHelp(gather);
});

export const dispatchCommand = Effect.fn("directCommands.dispatchCommand")(function* ({ dir }: Reader, words: Array<string>) {
  // A handler may restore stdout early; failed selection and unknown commands need the finalizer.
  return yield* Effect.acquireUseRelease(
    Effect.flatMap(divertStdout, Effect.cached),
    restore => Effect.gen(function* () {
      const { office, gather } = yield* selected(dir);
      return yield* dispatchGathered(office, gather, words, restore);
    }),
    restore => restore,
  );
});
