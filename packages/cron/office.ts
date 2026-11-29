import { Package } from "@office/sdk";
import type { CommandInputs, Lifecycle, Problem } from "@office/sdk/legacy";
import { effectiveJobs, type EffectiveJob, timerUnit } from "./effective.ts";
import { cron } from "./handles.ts";
import { type GivenSettings, jobName, jobNameLength, scriptPath } from "./rules.ts";
import { runJob } from "./runner.ts";
import { scheduleCharacters } from "./schedule.ts";

const schedule = { type: "string", pattern: scheduleCharacters } as const;

const script = { type: "string", pattern: scriptPath.source } as const;

const settings = {
  type: "object",
  additionalProperties: false,
  properties: {
    jobs: {
      description: "The office's own jobs, by name: each a schedule and a script in the office folder. Their ids are office.<name>.",
      type: "object",
      propertyNames: { pattern: jobName.source, maxLength: jobNameLength, not: { enum: ["constructor", "prototype"] } },
      additionalProperties: { type: "object", additionalProperties: false, required: ["schedule", "script"], properties: { schedule, script } },
    },
    overrides: {
      description: "Changes to packages' jobs, by id (package.<package>.<job>, as office cron list prints): a new schedule, or enabled: false.",
      type: "object",
      propertyNames: { pattern: "^[a-z0-9][a-z0-9-]*(\\.[a-z0-9][a-z0-9-]*){1,2}$" },
      additionalProperties: { type: "object", additionalProperties: false, properties: { schedule, enabled: { type: "boolean" } } },
    },
  },
} as const;

/** The jobs that apply now. */
function current({ office, entries, settings }: Lifecycle<GivenSettings>): EffectiveJob[] {
  return effectiveJobs(office, entries(cron.jobs), settings);
}

/** Refuses extra words. */
function requireArgs({ args }: CommandInputs<object>, words: number, usage: string): void {
  if (args.length !== words) throw new Error(`usage: office ${usage}`);
}

export default Package.legacy({
  settings,
  commands: {
    "cron list": {
      summary: "List the jobs that apply in this office, by id",
      result(inputs) {
        requireArgs(inputs, 0, "cron list");

        return current(inputs).map(job => job.id).join("\n");
      },
    },
    "cron run": {
      summary: "Run a job now, by its id, as its timer does; exits with its script's status",
      usage: "<job-id>",
      async run(inputs) {
        requireArgs(inputs, 1, "cron run <job-id>");
        const [id] = inputs.args;
        const job = current(inputs).find(each => each.id === id);

        if (job === undefined) throw new Error(`cron ${id}: not enabled for this office; see office cron list`);

        process.exitCode = await runJob(inputs.office, job);
      },
    },
  },
  setup(ctx) {
    ctx.registry(cron.jobs);
  },
  sync(inputs) {
    current(inputs);
  },
  check(inputs) {
    const { office, host } = inputs;
    const wanted = new Map(current(inputs).map(job => [job.id, job]));
    const installed = new Map(host.timers.status().map(timer => [timer.id, timer]));
    const problems: Problem[] = [];

    for (const [id, job] of wanted) {
      const timer = installed.get(id);
      const unit = `${timerUnit(office, id)}.timer`;

      if (timer === undefined || timer.files === "service") problems.push({ level: "failed", message: `${unit} is missing (run office up)` });
      else if (timer.files === "timer") problems.push({ level: "failed", message: `${timerUnit(office, id)}.service is missing (run office up)` });
      else if (!timer.active) problems.push({ level: "failed", message: `${unit} is inactive (run office up)` });
      else if (timer.calendar !== job.calendar || !timer.persistent) problems.push({ level: "failed", message: `${unit}: its installed schedule differs from ${job.calendar} (run office up)` });
    }

    // Each unit file of a job no longer applying, as it is installed: a pair, or a lone timer or service.
    for (const [id, timer] of installed) {
      if (wanted.has(id)) continue;

      for (const suffix of timer.files === "pair" ? ["timer", "service"] : [timer.files]) {
        problems.push({ level: "failed", message: `${timerUnit(office, id)}.${suffix} is no longer wanted: no job ${id} applies (office up removes it)` });
      }
    }

    return problems;
  },
  up(inputs) {
    const { host } = inputs;

    return host.timers.set(current(inputs).map(job => ({ id: job.id, calendar: job.calendar, run: ["cron", "run", job.id] })));
  },
  down({ host }) {
    return host.timers.clear();
  },
});
