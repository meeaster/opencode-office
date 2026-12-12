import { expect, setDefaultTimeout, test } from "bun:test";
import { declaration } from "./package-command.fixture.ts";
import { noise, office } from "./package-command-output.fixture.ts";

setDefaultTimeout(30_000);

// Declares two cron jobs and two references, through handles with the registries' ids, when its setup runs with REPORT_FULL.
const report = declaration("report", `{
  setup: c => Effect.gen(function* () {
    if (!process.env.REPORT_FULL) return;
    yield* cron.jobs.add(c, { name: "digest", schedule: "@daily", script: "scripts/job.sh" });
    yield* cron.jobs.add(c, { name: "hourly", schedule: "@hourly", script: "scripts/job.sh" });
    yield* references.add(c, { name: "zeta", url: "https://example.invalid/zeta.git", ref: "main" });
    yield* references.add(c, { name: "alpha", url: "https://example.invalid/alpha.git" });
  }),
}`, 'import { cron } from "@office/core/cron/handles";\nimport { references } from "@office/core/references/handles";', ["cron", "references"]);

const clean = (stdout: string) => ({ status: 0, stdout, stderr: noise });

for (const launcher of ["compiled", "source"] as const) {
  test(`${launcher}: cron list and references list print only their text beside a noisy package`, async () => {
    using f = await office(report, `{ cron: { overrides: {
      "package.references.update": { enabled: false },
      "package.office.upgrade-tools": { enabled: false },
      "package.opencode.upgrade": { enabled: false },
    } } }`);
    const full = { REPORT_FULL: "1" };

    expect(f.streams(launcher, ["cron", "list"], full)).toEqual(clean("package.report.digest\npackage.report.hourly\n"));
    expect(f.streams(launcher, ["references", "list"], full)).toEqual(clean("zeta\thttps://example.invalid/zeta.git @ main\tpackage report\nalpha\thttps://example.invalid/alpha.git\tpackage report\n"));

    // Nothing applies, and nothing is listed: no bytes at all.
    for (const words of [["cron", "list"], ["references", "list"]]) {
      expect(f.streams(launcher, words)).toEqual(clean(""));
    }

    // Extra words fail with nothing on standard output.
    const failing = (words: Array<string>, message: string) => {
      const result = f.streams(launcher, words, full);

      expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 1, stdout: "" });
      expect(result.stderr).toStartWith(noise);
      expect(result.stderr).toContain(message);
    };

    failing(["cron", "list", "extra"], "usage: office cron list");
    failing(["references", "list", "extra"], "office references list takes no arguments, not extra");

    const help = f.streams(launcher, ["--help"]);

    expect({ status: help.status, stderr: help.stderr }).toEqual({ status: 0, stderr: noise });

    for (const line of ["  references list    Show desired references", "  cron list    List the jobs"]) {
      expect(help.stdout).toContain(line);
    }
  });
}
