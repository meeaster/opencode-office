# Cron in Office Desktop

Select both `cron` and `desktop` for the read-only **Cron** page. The schedule is today in UTC. Each dot is a scheduled start. A line connects jobs due in the same minute. Repeated schedules have one row per occurrence, grouped into pages of 40 start times. Jobs not due today are listed separately.

- Select a row for its effective schedule, package default and office override (when applicable), installed timer and latest service evidence. Use Tab and Enter to navigate. Back returns to the originating control.
- **Timer checks** compares generated user timer and service files, persistence, calendar and active state. It also lists leftover generated files. A matching timer says nothing about script success. Use `office check` for the authoritative host diagnostics.
- **Compare starts** intersects the latest observed service intervals for those jobs today. These are service times, including the launcher, not measured script times. A manual run of the service or a persistent timer catching up can start outside the scheduled minute. For repeating schedules the comparison uses the same latest service evidence across occurrences. The page cannot identify the trigger or infer contention.

The authenticated Desktop route is `GET /api/cron/score`. It reads `office cron list --json` in the office so the same registry, settings, overrides and script checks apply as at the CLI. This option returns effective IDs, schedules, systemd calendars, declared package schedules and whether an office schedule override applies. Plain `office cron list` prints IDs. Disabled jobs are absent. Invalid configuration fails the read; a failed refresh marks any retained snapshot stale.

The API reads selected properties from user systemd and up to 4,096 matching manager lifecycle entries since UTC midnight. Start and finish must share a service and invocation ID. A running sample also requires the same live invocation and a main process. Missing evidence means unknown. No script output, environment, file paths or journal messages are returned. There is no Cron run archive.

Desktop refreshes on connection, UTC rollover, changes to office.yaml and existing user unit directories, and manager lifecycle events for installed timers and services. Changes to generated units update the journal subscription. Use Refresh for a newer running sample, changes to package code or a host without journal access. There is no idle polling.
