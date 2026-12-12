import { Effect, Result, Schema } from "effect";
import { Package, PackageError } from "@office/core/sdk";
import type { CommandInputs, Lifecycle, Problem } from "@office/core/sdk";
import { effectiveJobs, timerUnit } from "./effective.ts";
import { cron } from "./handles.ts";
import { JobName, ScriptPath } from "./rules.ts";
import { runJob } from "./runner.ts";
import { scheduleCharacters } from "./schedule.ts";

const ScheduleText = Schema.String.check(Schema.isPattern(new RegExp(scheduleCharacters)));

/**
 * A mapping whose keys decode by `key`, a bad one reported at that key: a record's own key schema
 * would report it as an undeclared key.
 */
function mappingBy<V extends Schema.Top>(key: Schema.ConstraintDecoder<string>, value: V) {
  return Schema.Record(Schema.String, value).check(Schema.makeFilter((record, _ast, options) =>
    Object.keys(record).flatMap((entry) => {
      const result = Schema.decodeUnknownResult(key, options)(entry);

      return Result.isFailure(result) ? [{ path: [entry], issue: result.failure.issue }] : [];
    })));
}

const settings = Schema.Struct({
  jobs: Schema.optionalKey(mappingBy(JobName, Schema.Struct({ schedule: ScheduleText, script: ScriptPath })).annotate({
    description: "The office's own jobs, by name: each a schedule and a script in the office folder. Their ids are office.<name>.",
  })),
  overrides: Schema.optionalKey(mappingBy(
    Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){1,2}$/)),
    Schema.Struct({ schedule: Schema.optionalKey(ScheduleText), enabled: Schema.optionalKey(Schema.Boolean) }),
  ).annotate({
    description: "Changes to packages' jobs, by id (package.<package>.<job>, as office cron list prints): a new schedule, or enabled: false.",
  })),
});

type Settings = typeof settings.Type;

/** The jobs that apply now. */
const current = ({ office, entries, settings }: Lifecycle<Settings>) => effectiveJobs(office, entries(cron.jobs), settings);

/** Refuses extra words. */
const requireArgs = ({ args }: CommandInputs<Settings>, words: number, usage: string) => args.length === words ? Effect.void : Effect.fail(new PackageError({ message: `usage: office ${usage}` }));

export default Package.define({
  settings,
  commands: {
    "cron list": {
      summary: "List the jobs that apply in this office, by id (--json includes schedules)",
      result: inputs => Effect.gen(function* () {
        if (inputs.args.length === 1 && inputs.args[0] === "--json") {
          const declarations = new Map(inputs.entries(cron.jobs).map(({ owner, value }) => [`package.${owner}.${value.name}`, value.schedule]));

          return JSON.stringify((yield* current(inputs)).map(({ id, schedule, calendar }) => ({
            id, schedule, calendar, declared: declarations.get(id), override: inputs.settings.overrides?.[id]?.schedule !== undefined,
          })));
        }
        yield* requireArgs(inputs, 0, "cron list");

        return (yield* current(inputs)).map(job => job.id).join("\n");
      }),
    },
    "cron run": {
      summary: "Run a job now, by its id, as its timer does; exits with its script's status",
      usage: "<job-id>",
      run: inputs => Effect.gen(function* () {
        yield* requireArgs(inputs, 1, "cron run <job-id>");
        const [id] = inputs.args;
        const job = (yield* current(inputs)).find(each => each.id === id);

        if (job === undefined) {
          return yield* new PackageError({ message: `cron ${id}: not enabled for this office; see office cron list` });
        }

        const code = yield* runJob(inputs.office, job);

        // A command has no status of its own to return: the script's is the process's.
        yield* Effect.sync(() => { process.exitCode = code; });
      }),
    },
  },
  setup: ctx => ctx.registry(cron.jobs),
  sync: inputs => Effect.asVoid(current(inputs)),
  check: inputs => Effect.gen(function* () {
    const { office, host } = inputs;
    const wanted = new Map((yield* current(inputs)).map(job => [job.id, job]));
    const installed = new Map((yield* host.timers.status()).map(timer => [timer.id, timer]));
    const problems: Array<Problem> = [];

    for (const [id, job] of wanted) {
      const timer = installed.get(id);
      const unit = `${timerUnit(office, id)}.timer`;

      if (timer === undefined || timer.files === "service") {
        problems.push({ level: "failed", message: `${unit} is missing (run office up)` });
      } else if (timer.files === "timer") {
        problems.push({ level: "failed", message: `${timerUnit(office, id)}.service is missing (run office up)` });
      } else if (!timer.active) {
        problems.push({ level: "failed", message: `${unit} is inactive (run office up)` });
      } else if (timer.calendar !== job.calendar || !timer.persistent) {
        problems.push({ level: "failed", message: `${unit}: its installed schedule differs from ${job.calendar} (run office up)` });
      }
    }

    // Each unit file of a job no longer applying, as it is installed: a pair, or a lone timer or service.
    for (const [id, timer] of installed) {
      if (wanted.has(id)) {
        continue;
      }

      for (const suffix of timer.files === "pair" ? ["timer", "service"] : [timer.files]) {
        problems.push({ level: "failed", message: `${timerUnit(office, id)}.${suffix} is no longer wanted: no job ${id} applies (office up removes it)` });
      }
    }

    return problems;
  }),
  up: inputs => Effect.gen(function* () {
    const jobs = yield* current(inputs);

    return yield* inputs.host.timers.set(jobs.map(job => ({ id: job.id, calendar: job.calendar, run: ["cron", "run", job.id] })));
  }),
  down: ({ host }) => host.timers.clear(),
});
