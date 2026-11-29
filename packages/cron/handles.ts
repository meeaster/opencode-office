import { Registry } from "@office/sdk";
import { Job } from "./rules.ts";

export type { GivenSettings, Job, When } from "./rules.ts";

export const cron = {
  /** Declares a job whose id is `package.<package>.<name>`. */
  jobs: Registry.define({ id: "cron.jobs", schema: Job, key: job => job.name, keyScope: "package" }),
};
