import { Effect } from "effect";

import { checkLine, type Report } from "../../src/commands/check/context.ts";

/** A check's `report` that collects what each check reports, and `lines()` as office check prints them. */
export function collectReports() {
  const reports: Parameters<Report>[] = [];
  const report: Report = (...reported) => Effect.sync(() => void reports.push(reported));

  return { report, reports, lines: () => reports.map(reported => checkLine(...reported)) };
}
