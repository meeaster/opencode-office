import { Effect } from "effect";
import { divertStdout } from "../command-stdout.ts";
import { dispatchGathered } from "../direct-commands.ts";
import { OfficeError } from "../office-error.ts";
import { replayProject } from "./replay.ts";

export const runApplied = Effect.fn("application.dispatch")(function* (dir: string, args: Array<string>) {
  const [route, ...words] = args;
  if (route === "up") {
    const { runAppliedUp } = yield* Effect.promise(() => import("./lifecycle.ts"));
    return yield* runAppliedUp(dir, words);
  }
  if (route !== "applied" || !words.length) {
    return yield* new OfficeError({ message: "Expected an applied command" });
  }
  if (words.length === 1 && words[0] === "down") {
    const { runAppliedDown } = yield* Effect.promise(() => import("./lifecycle.ts"));
    return yield* runAppliedDown(dir);
  }
  if (words.length === 2 && words[0] === "desktop" && words[1] === "serve") {
    const restore = yield* divertStdout;
    const { office, gather } = yield* replayProject(dir);
    const result = yield* dispatchGathered(office, gather, words, restore);
    if (!result.found) {
      return yield* new OfficeError({ message: "Desktop is not in the synced selection; run office sync" });
    }
    return;
  }
  const { runAppliedJob } = yield* Effect.promise(() => import("./jobs.ts"));
  const status = yield* runAppliedJob(dir, words);
  if (status !== 0) {
    process.exitCode = status;
  }
});
