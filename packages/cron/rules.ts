// What makes a job well formed, shared by the registry and the office's own jobs in the
// cron package's settings.
import { Schema } from "effect";
import { parseSchedule } from "./schedule.ts";

/** A settings value as the cron package's commands and functions get it, and as the office CLI passes it: plain data. */
export type Given = null | undefined | boolean | number | string | ReadonlyArray<Given> | { readonly [key: string]: Given };

/** The cron package's settings, unchecked: `jobs` and `overrides`, and anything else, which is refused. */
export type GivenSettings = { readonly [key: string]: Given };

export const whens = ["host", "managed-host"] as const;

/** Where a job runs: `host` covers a managed host too. Without `when`, in both. */
export type When = (typeof whens)[number];

/** A job name: it becomes part of a systemd unit's name, so it is short and plain. */
export const jobName = /^[a-z0-9][a-z0-9-]*$/;

/** The longest job name, leaving room for the office's and the package's names in a unit's. */
export const jobNameLength = 48;

/** A relative `.sh` path with no `..`, `.` or empty part, and nothing a shell would read. */
export const scriptPath = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*\.sh$/;

export const reservedNames = ["constructor", "prototype", "__proto__"];

/** A job name as a schema checks it, in a registry entry or as a key of the office's own jobs. */
export const JobName = Schema.String.check(
  Schema.isPattern(jobName),
  Schema.isMaxLength(jobNameLength),
  Schema.makeFilter((name: string) => !reservedNames.includes(name), { message: "must not be constructor, prototype or __proto__" }),
);

export const ScriptPath = Schema.String.check(Schema.isPattern(scriptPath));

/** A job as a package declares it: `script` is a `.sh` file in the package, run from the office folder. */
export const Job = Schema.Struct({
  name: JobName,
  schedule: Schema.String,
  script: ScriptPath,
  when: Schema.optionalKey(Schema.Literals(whens)),
}).check(Schema.makeFilter(({ schedule }) => scheduleProblem(schedule) ?? true));

export type Job = typeof Job.Type;

export function scheduleProblem(schedule: Given): string | undefined {
  if (typeof schedule !== "string" || parseSchedule(schedule) === undefined) {
    return `schedule must be five UTC cron fields or a macro such as @daily, not ${JSON.stringify(schedule)}`;
  }
}

/** The problem with a job's name, schedule and script as written, or undefined; `what` names it. */
export function jobProblem(what: string, schedule: Given, script: Given): string | undefined {
  const problem = scheduleProblem(schedule);

  if (problem) {
    return `${what}: ${problem}`;
  }

  if (typeof script !== "string" || !scriptPath.test(script)) {
    return `${what}: script must be a relative .sh path inside its folder, such as scripts/digest.sh, not ${JSON.stringify(script)}`;
  }
}

/** The problem with a job name, or undefined. */
export function nameProblem(name: Given): string | undefined {
  if (typeof name !== "string" || !jobName.test(name) || name.length > jobNameLength || reservedNames.includes(name)) {
    return `job name ${JSON.stringify(name)} must be at most ${jobNameLength} lowercase letters, digits and dashes, starting with a letter or digit`;
  }
}

/** Whether `value` is one of the modes a job can be for. */
export function isWhen(value: Given): value is When {
  return whens.some(mode => mode === value);
}
