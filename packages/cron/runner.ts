// Running a job: its script runs as a file with /bin/sh from the office folder, never as an
// interpolated command.
import { Console, Effect } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import type { EffectiveJob, JobOffice } from "./effective.ts";

/** The office as running a job needs it: also the command that runs office, for scripts. */
export type RunOffice = JobOffice & { readonly launcher: string };

/**
 * Runs the job's script on the caller's terminal. Succeeds with the script's exit status, 1 when a
 * signal ended it.
 */
export const runJob = Effect.fn("cron.runJob")(function* (office: RunOffice, job: Pick<EffectiveJob, "id" | "script">) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Not detached, as a job run from a terminal stops with it.
  const command = ChildProcess.make("/bin/sh", [job.script], {
    cwd: office.dir, env: { OFFICE_CRON_COMMAND: office.launcher }, extendEnv: true, detached: false, stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  const code = yield* Effect.scoped(Effect.gen(function* () {
    const child = yield* spawner.spawn(command);

    // Once the script started, its exit code fails only when a signal ended it.
    return yield* child.exitCode.pipe(Effect.map(Number), Effect.orElseSucceed(() => 1));
  }));

  yield* Console.log(`office cron: ${job.id} exited ${code}`);

  return code;
});
