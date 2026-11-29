import { Registry } from "@office/sdk";
import { type Job, jobName, jobNameLength, reservedNames, scheduleProblem, scriptPath, whens } from "./rules.ts";

export type { GivenSettings, Job, When } from "./rules.ts";

export const cron = {
  /** Declares a job whose id is `package.<package>.<name>`. */
  jobs: Registry.legacy<Job>({
    id: "cron.jobs",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["name", "schedule", "script"],
      properties: {
        name: { type: "string", pattern: jobName.source, maxLength: jobNameLength, not: { enum: reservedNames } },
        schedule: { type: "string" },
        script: { type: "string", pattern: scriptPath.source },
        when: { enum: whens },
      },
    },
    check({ schedule }) {
      const problem = scheduleProblem(schedule);

      if (problem) throw new Error(problem);
    },
    key: j => j.name,
    keyScope: "package",
  }),
};
