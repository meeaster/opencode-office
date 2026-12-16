# Cron

Cron requires the [systemd](../systemd/README.md) package, which runs each job that applies as a persistent user timer: in `setup`, cron adds one timer resolver with `systemd.timers.add`. `Standard()` selects both; `Cron()` alone fails with `cron requires systemd; yield* Systemd()`. `office check` reports the timers on `package systemd:` lines, and `office down` removes them through the systemd package's down hook.

## Cron in Office Desktop

Select both `cron` and `desktop` for the read-only **Cron** page. The schedule is today in UTC. Each dot is a scheduled start. A line connects jobs due in the same minute. Repeated schedules have one row per occurrence, grouped into pages of 40 start times. Jobs not due today are listed separately.

- Select a row for its effective schedule, package default and office override (when applicable), installed timer and latest service evidence. Use Tab and Enter to navigate. Back returns to the originating control.
- **Timer checks** compares the timer and service files the systemd package generated for cron (those whose second line is `# Owner: package cron`), persistence, calendar and active state. It also lists leftover generated files. A matching timer says nothing about script success. Use `office check` for the authoritative host diagnostics.
- **Compare starts** intersects the latest observed service intervals for those jobs today. These are service times, including the launcher, not measured script times. A manual run of the service or a persistent timer catching up can start outside the scheduled minute. For repeating schedules the comparison uses the same latest service evidence across occurrences. The page cannot identify the trigger or infer contention.

The authenticated Desktop route is `GET /api/cron/score`. It reads the recorded plan, falling back to synced jobs if the plan failed or is unavailable. Check the source label. Run `office plan` after editing `office.ts`; refreshing the page does not evaluate project code.

The API reads selected properties from user systemd and up to 4,096 matching manager lifecycle entries since UTC midnight. Start and finish must share a service and invocation ID. A running sample also requires the same live invocation and a main process. Missing evidence means unknown. No script output, environment, file paths or journal messages are returned. There is no Cron run archive.

Desktop refreshes on connection, UTC rollover, changes to plan and sync records and existing user unit directories, and manager lifecycle events for installed timers and services. Changes to generated units update the journal subscription. Use Refresh for a newer running sample or a host without journal access. There is no idle polling.

## Running a synced job

From the office root, `office --office "$PWD" applied cron run <id>` runs the same job as the timer. It reads the last completed sync without loading owner TypeScript. Package scripts must match their synced deliveries. Office-owned scripts are live: edits take effect on the next run. Both run through `/bin/sh` from the office root and return the script's exit status.

After changing a schedule, run `office sync` to publish the job and `office up` to replace the timer. Until then an old timer may fire on its old schedule. A job removed or disabled by sync fails as stale.

Inside a script, quote `"$OFFICE_CRON_COMMAND"` as one executable. For example, `exec "$OFFICE_CRON_COMMAND" --office "$PWD" applied references update` uses synced references. The tool maintenance job uses `applied upgrade-tools --commit`. The OpenCode timer invokes `applied command opencode upgrade` to screen a native update and follow the synced server activation policy. The outer `applied cron run <id>` checks that the job is still enabled.
