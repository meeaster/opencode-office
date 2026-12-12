// An example of a package's full-sync work. At each full `office sync` it checks that every mirror
// with a URL answers, one item per mirror: an unreachable one fails that item, and sync, without
// stopping the others.
import { Effect, Stream } from "effect";
import { ChildProcess } from "effect/process";
import { Package } from "@office/core/sdk";
import type { SyncItem } from "@office/core/sdk";
import { settingsSchema } from "./settings.ts";

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => Stream.mkString(Stream.decodeText(stream));

export default Package.define({
  settings: settingsSchema,
  fullSync: ({ settings }) => Effect.succeed(settings.mirrors.flatMap(({ name, url }): Array<SyncItem> => url === undefined ? [] : [{
    item: name,
    run: output => Effect.scoped(Effect.gen(function* () {
      const git = yield* ChildProcess.make("git", ["ls-remote", url, "HEAD"], { env: { GIT_TERMINAL_PROMPT: "0" }, extendEnv: true, stdin: "ignore" });
      const [head, errors, status] = yield* Effect.all([text(git.stdout), text(git.stderr), git.exitCode], { concurrency: "unbounded" });

      const lines = errors.trim().split("\n");

      if (status !== 0) {
        return { ok: false, reason: lines.find(line => line.startsWith("fatal:")) ?? lines.at(-1) ?? `git ls-remote exited ${status}` };
      }
      output(head.trim());

      return { ok: true, summary: "reachable" };
    })),
  }])),
});
