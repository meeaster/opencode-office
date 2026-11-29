// Running a job: its script runs as a file with /bin/sh from the office folder, never as an
// interpolated command.
import { spawn } from "node:child_process";

import type { EffectiveJob, JobOffice } from "./effective.ts";

/** The office as running a job needs it: also the command that runs office, for scripts. */
export type RunOffice = JobOffice & { readonly launcher: string };

/** Runs the job's script. Returns the script's exit status. */
export async function runJob(office: RunOffice, job: Pick<EffectiveJob, "id" | "script">): Promise<number> {
  const code = await new Promise<number>((done, fail) => {
    const child = spawn("/bin/sh", [job.script], {
      cwd: office.dir,
      stdio: "inherit",
      env: { ...process.env, OFFICE_CRON_COMMAND: office.launcher },
    });

    child.on("error", fail);
    child.on("exit", status => done(status ?? 1));
  });

  console.log(`office cron: ${job.id} exited ${code}`);

  return code;
}
