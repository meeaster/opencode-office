import { Package } from "@office/core/sdk";
import definition from "./office.ts";

export const Cron = Package.declare(import.meta.url, {
  id: "cron",
  description: "Scheduled jobs: packages declare theirs with cron.jobs.add, the office adds its own and overrides packages' in this package's settings, and office up runs them as systemd user timers, which run a job missed while the computer was off.",
  integrations: { desktop: "./desktop.ts" },
}, definition);
