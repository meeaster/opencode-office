// Sync projects effectiveJobs for scheduled runs. Interactive commands resolve their own inputs.
import { join, relative } from "node:path";

import { Effect, FileSystem } from "effect";
import { PackageError } from "@office/core/sdk";
import { jobProblem, nameProblem } from "./rules.ts";
import type { Given, GivenSettings, Job } from "./rules.ts";
import { calendar, parseSchedule } from "./schedule.ts";

/** The office as `effectiveJobs` needs it: the SDK's office has these and more. */
export type JobOffice = { readonly dir: string; readonly name: string };

/** A declared job as `entries(jobs)` returns it: its value, the package that added it, and that package's folder. */
type DeclaredJob = { readonly value: Job; readonly owner: string; readonly folder: string };

/** A job that applies: its id, its owner (a package, or `office`), its schedule after overrides, the systemd calendar for it, and its script's absolute path. */
export type EffectiveJob = { id: string; owner: string; schedule: string; calendar: string; script: string };

/** A job before overrides decide whether it runs. */
type Candidate = { id: string; owner: string; folder: string; schedule: string; script: string; enabled: boolean };

type Override = { schedule?: string; enabled?: boolean };

function isRecord(value: Given): value is GivenSettings {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The office's own jobs from the settings, each checked as a declared job is. */
function officeJobs(office: JobOffice, settings: GivenSettings, errors: Array<string>): Array<Candidate> {
  const own = settings.jobs ?? {};

  if (!isRecord(own)) {
    errors.push("cron settings: jobs must map job names to a schedule and a script");

    return [];
  }

  return Object.entries(own).flatMap(([name, job]) => {
    const id = `office.${name}`;
    const named = nameProblem(name);

    if (named !== undefined) {
      errors.push(`cron ${id}: ${named}`);

      return [];
    }

    if (!isRecord(job) || Object.keys(job).some(key => key !== "schedule" && key !== "script")) {
      errors.push(`cron ${id}: must have a schedule and a script, and nothing else`);

      return [];
    }

    const problem = jobProblem(`cron ${id}`, job.schedule, job.script);

    if (problem !== undefined || typeof job.schedule !== "string" || typeof job.script !== "string") {
      errors.push(problem ?? `cron ${id}: not a job`);

      return [];
    }

    return [{ id, owner: "office", folder: office.dir, schedule: job.schedule, script: job.script, enabled: true }];
  });
}

/** The overrides from the settings, by job id. */
function overrides(settings: GivenSettings, errors: Array<string>): Map<string, Override> {
  const read = new Map<string, Override>();
  const given = settings.overrides ?? {};

  if (!isRecord(given)) {
    errors.push("cron settings: overrides must map job ids to a schedule, enabled or both");

    return read;
  }

  for (const [id, override] of Object.entries(given)) {
    if (!isRecord(override) || Object.keys(override).some(key => key !== "schedule" && key !== "enabled")) {
      errors.push(`cron override ${id}: can only set schedule and enabled`);
      continue;
    }

    const { schedule, enabled } = override;

    if (enabled !== undefined && typeof enabled !== "boolean") {
      errors.push(`cron override ${id}: enabled must be true or false`);
      continue;
    }

    if (schedule !== undefined && (typeof schedule !== "string" || parseSchedule(schedule) === undefined)) {
      errors.push(`cron override ${id}: schedule must be five UTC cron fields or a macro such as @daily, not ${JSON.stringify(schedule)}`);
      continue;
    }

    read.set(id, { schedule, enabled });
  }

  return read;
}

/** The file a script names under `folder`: a regular file, reached through no symlink below the folder. */
const scriptFile = Effect.fnUntraced(function* (folder: string, script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = join(yield* fs.realPath(folder), script);
  const regular = (yield* fs.lstat(path)).type === "File" && (yield* fs.realPath(path)) === path;

  return regular ? path : undefined;
}, Effect.orElseSucceed(() => undefined));

/** Recheck a projected path at execution: owner scripts are live, but redirects never are. */
export const checkJobScript = Effect.fn("cron.checkJobScript")(function* (folder: string, job: Pick<EffectiveJob, "id" | "script">) {
  const path = relative(folder, job.script);
  if (!job.script.startsWith(folder + "/") || (yield* scriptFile(folder, path)) !== job.script) {
    return yield* new PackageError({ message: `cron ${job.id}: expected a regular script without redirects at ${job.script}; repair it or run office sync` });
  }
});

/** The unit name, without its suffix, of the user timer the systemd package writes for the job: the cron package's timer `id`. */
export function timerUnit(office: Pick<JobOffice, "name">, id: string): string {
  return `office-${office.name}-cron-${id}`;
}

/**
 * The jobs that apply to `office`, in order: the office's own, then each package's as `entries`
 * lists them. Every job is checked, a disabled one too: its schedule, and a
 * script that is a regular file in its folder. An override names a package's job by id; one naming
 * no declared job, or one of the office's own, is an error. A schedule restricting both day fields
 * is refused, since a timer can't express cron's either-day rule, as is an id too long for a unit
 * name. Fails naming every problem.
 */
export const effectiveJobs = Effect.fn("cron.effectiveJobs")(function* (office: JobOffice, entries: ReadonlyArray<DeclaredJob>, settings: GivenSettings) {
  const errors: Array<string> = [];
  const changes = overrides(settings, errors);
  const candidates = officeJobs(office, settings, errors);
  const ids = new Set(candidates.map(job => job.id));

  for (const { value, owner, folder } of entries) {
    const id = `package.${owner}.${value.name}`;

    if (ids.has(id)) {
      errors.push(`package ${owner}: declares the job ${value.name} twice`);
      continue;
    }

    ids.add(id);
    const override = changes.get(id);

    candidates.push({ id, owner, folder, schedule: override?.schedule ?? value.schedule, script: value.script, enabled: override?.enabled !== false });
  }

  for (const id of changes.keys()) {
    if (id.startsWith("office.")) {
      errors.push(`cron override ${id}: the office's own jobs have no overrides; change the job under jobs`);
    } else if (!ids.has(id)) {
      errors.push(`cron override ${id}: no selected package declares this job; see office cron list`);
    }
  }

  const applying: Array<EffectiveJob> = [];

  for (const job of candidates) {
    const script = yield* scriptFile(job.folder, job.script);
    const fields = parseSchedule(job.schedule);

    if (script === undefined) {
      errors.push(`cron ${job.id}: ${job.script} must be an existing regular script inside ${job.owner === "office" ? "the office folder" : `package ${job.owner}'s folder`}, with no symlink`);
    }

    if (fields === undefined) {
      errors.push(`cron ${job.id}: schedule must be five UTC cron fields or a macro such as @daily, not ${JSON.stringify(job.schedule)}`);
    }

    if (script === undefined || fields === undefined || !job.enabled) {
      continue;
    }

    if (fields.days.size > 0 && fields.weekdays.size > 0) {
      errors.push(`cron ${job.id}: "${job.schedule}" restricts both the day of the month and the weekday, which a systemd timer can't express`);
    } else if (`${timerUnit(office, job.id)}.service`.length > 255) {
      errors.push(`cron ${job.id}: its systemd unit name is too long; shorten the office or package name`);
    } else {
      applying.push({ id: job.id, owner: job.owner, schedule: job.schedule, calendar: calendar(fields), script });
    }
  }

  if (errors.length) {
    return yield* new PackageError({ message: errors.join("\n") });
  }

  return applying;
});
