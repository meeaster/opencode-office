import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { disabled, lifecycleProject } from "./lifecycle-project.fixture.ts";
import type { LifecycleProject } from "./lifecycle-project.fixture.ts";

const digest = { name: "digest", schedule: "@daily", script: "digest.sh" };
const heartbeat = { schedule: "@hourly", script: "scripts/heartbeat.sh" };
const references = { ...disabled, "package.references.update": { schedule: "0 5 * * *" } };

function report(o: LifecycleProject, jobs: Array<typeof digest>, noisy = false) {
  o.pkg("report", `{setup: ctx => Effect.gen(function* () {
    for (const job of ${JSON.stringify(jobs)}) yield* cron.jobs.add(ctx, job);
    ${noisy ? String.raw`console.log("setup log"); process.stdout.write("setup write\n"); yield* Effect.promise(() => Promise.resolve()); console.info("setup later");` : ""}
  })}`, `import { cron } from "@office/core/cron/handles"; ${noisy ? 'console.log("module log");' : ""}`, 'requires:["cron"]');
}

test("desired cron list keeps logs off stdout, runs live scripts with their exit status and distinguishes applied jobs", async () => {
  using o = await lifecycleProject();
  o.select(["report"], { options: { cron: { jobs: { heartbeat }, overrides: references } } });
  report(o, []);
  o.write(heartbeat.script, 'pwd > heartbeat-ran; printf "%s" "$OFFICE_CRON_COMMAND" > launcher');
  o.sync();
  const jobs = [digest, { ...digest, name: "boxed", schedule: "@weekly" }];
  o.write("packages/local/report/digest.sh", "echo digest; exit 23");
  report(o, jobs, true);
  const noise = "module log\nsetup log\nsetup write\nsetup later\n";
  expect(o.invoke("cron", "list")).toEqual({
    status: 0, stdout: "office.heartbeat\npackage.references.update\npackage.report.digest\npackage.report.boxed\n", stderr: noise,
  });
  report(o, jobs);
  expect(o.cli(23, "cron", "run", "package.report.digest")).toBe("digest\noffice cron: package.report.digest exited 23\n");
  expect(o.cli(1, "applied", "cron", "run", "package.report.digest")).toContain("stale timer");
  o.cli(0, "cron", "run", "office.heartbeat");
  expect(o.read("heartbeat-ran")).toBe(`${o.dir}\n`);
  expect(o.read("launcher")).toBe(o.exe);
  for (const id of ["package.office.upgrade-tools", "package.report.nope", "office.nope"]) {
    expect(o.cli(1, "cron", "run", id)).toContain(`cron ${id}: not enabled for this office`);
  }
  expect(o.cli(1, "cron", "run")).toContain("usage: office cron run <job-id>");
  o.select(["report"]);
  report(o, [], true);
  expect(o.invoke("cron", "list")).toEqual({ status: 0, stdout: "", stderr: noise });
}, 40_000);

test("invalid schedules, paths, settings, missing scripts and unknown overrides all fail before publication", async () => {
  using o = await lifecycleProject();
  report(o, []);
  o.select(["report"]);
  o.sync();
  const delivered = join(o.dir, ".office/packages/report/index.ts");
  const before = statSync(delivered).ino;
  const refused = (message: string) => {
    expect(o.cli(1, "sync", "--packages")).toContain(message);
    expect(statSync(delivered).ino).toBe(before);
  };
  report(o, [{ ...digest, schedule: "every tuesday" }]);
  refused("schedule must be five UTC cron fields");
  o.write("outside.sh", "true");
  report(o, [{ ...digest, script: "../outside.sh" }]);
  refused("script");
  report(o, [digest]);
  refused("cron package.report.digest: digest.sh must be an existing regular script");
  report(o, []);
  o.select(["report"], { options: { cron: { jobs: { heartbeat: { schedule: "@hourly" } } } } });
  refused('["heartbeat"]["script"]');
  for (const names of [["report"], []]) {
    o.select(names, { options: { cron: { overrides: { "package.report.digest": { enabled: false } } } } });
    const message = "cron override package.report.digest: no selected package declares this job";
    expect(o.cli(1, "cron", "list")).toContain(message);
    refused(message);
  }
  o.pkg("cron", "{}");
  o.select(["cron"]);
  expect(o.cli(1, "cron", "list")).toContain("duplicate selection of cron");
}, 40_000);
