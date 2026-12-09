// The cron package through the compiled office: jobs packages declare and the office's own from the
// cron package's settings, its commands, where each kind of mistake is caught, and a broken package
// stopping a named run.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { definitionText, writePackage } from "../support/test-package.ts";

const { root, exe, marker, write, read, commit, fixture, collector } = definitionFixture({ second: false, initialize: false });
const installed = (dir: string) => lstatSync(join(dir, ".office/packages/office")).ino;

/** A definition declaring `jobs` to the cron registry (handles match by id, so it needs no import). */
const handle = 'const cron = { jobs: Registry.define({id:"cron.jobs",schema:Schema.Struct({})}) };';
const declaring = (jobs: Array<object>, extra = "") => definitionText(`{setup: c => Effect.gen(function* () {for (const job of ${JSON.stringify(jobs)}) yield* cron.jobs.add(c, job); ${extra}})}`, handle);

/** office.yaml's cron entry, keeping the office's two default jobs off unless asked. */
const cronEntry = (settings = "") => `  - name: cron\n    settings: {overrides: {package.references.update: {enabled: false}, package.office.upgrade-tools: {enabled: false}, package.opencode.upgrade: {enabled: false}}${settings}}\n`;

/** Like `declaring`, printing to standard output as the module loads and while its setup runs, awaited parts included. */
const noisy = (jobs: Array<object>) => definitionText(
  `{setup: c => Effect.gen(function* () {for (const job of ${JSON.stringify(jobs)}) yield* cron.jobs.add(c, job); console.log("setup log"); process.stdout.write("setup write\\n"); yield* Effect.promise(() => Promise.resolve()); console.info("setup later");})}`,
  `${handle}\nconsole.log("module log");`,
);

test("jobs from packages and the office's settings: listed without a sync and run with their status", () => {
  const { dir, env, cli, select } = fixture("cron-jobs");
  const report = join(dir, "packages/report");
  const noise = "module log\nsetup log\nsetup write\nsetup later\n";

  // A caller reads cron list's standard output as data: what packages print while loading goes to standard error.
  const streams = (...args: Array<string>) => {
    const result = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: root, env });

    expect(result.exitCode, result.stderr.toString()).toBe(0);

    return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  select(`  - name: report\n  - name: cron\n    settings:\n      jobs: {heartbeat: {schedule: '@hourly', script: scripts/heartbeat.sh}}\n      overrides: {package.office.upgrade-tools: {enabled: false}, package.opencode.upgrade: {enabled: false}, package.references.update: {schedule: '0 5 * * *'}}\n`);
  writePackage(join(report, "office.ts"), declaring([]));
  write(join(dir, "scripts/heartbeat.sh"), 'pwd > heartbeat-ran; printf "%s" "$OFFICE_CRON_COMMAND" > launcher');
  cli(0, "sync");

  // A synced local package's edit is read by the next command, without a sync; both declared jobs are listed.
  const jobs = [{ name: "digest", schedule: "@daily", script: "scripts/digest.sh" }, { name: "boxed", schedule: "@weekly", script: "scripts/digest.sh" }];

  writePackage(join(report, "office.ts"), declaring(jobs));
  write(join(report, "scripts/digest.sh"), "echo digest; exit 23");
  expect(cli(0, "cron", "list")).toBe("office.heartbeat\npackage.references.update\npackage.report.digest\npackage.report.boxed\n");
  writePackage(join(report, "office.ts"), noisy(jobs));
  expect(streams("cron", "list")).toEqual({ stdout: "office.heartbeat\npackage.references.update\npackage.report.digest\npackage.report.boxed\n", stderr: noise });
  writePackage(join(report, "office.ts"), declaring(jobs));

  // A named run runs from the office folder with the launcher, and exits with the script's status.
  expect(cli(23, "cron", "run", "package.report.digest")).toBe("digest\noffice cron: package.report.digest exited 23\n");
  cli(0, "cron", "run", "office.heartbeat");
  expect(read(join(dir, "heartbeat-ran"))).toBe(`${dir}\n`);
  expect(read(join(dir, "launcher"))).toBe(exe);

  for (const id of ["package.office.upgrade-tools", "package.report.nope", "office.nope"]) {
    expect(cli(1, "cron", "run", id)).toContain(`cron ${id}: not enabled for this office`);
  }
  expect(cli(1, "cron", "run")).toContain("usage: office cron run <job-id>");

  // With no job that applies, the list is empty, also with a package printing as it loads.
  const config = join(dir, "office.yaml");
  const current = read(config);

  write(config, current.replace(/ {6}jobs: .*\n/, "").replace("{schedule: '0 5 * * *'}", "{enabled: false}"));
  writePackage(join(report, "office.ts"), noisy([]));
  expect(streams("cron", "list")).toEqual({ stdout: "", stderr: noise });

  // The keys before cron was a package are unknown to every command that reads office.yaml in full.
  for (const old of [`${current}cron: {heartbeat: {schedule: '@hourly', script: scripts/heartbeat.sh}}\n`, current.replace("  - name: report\n", "  - name: report\n    cron: {digest: {enabled: false}}\n")]) {
    write(config, old);

    for (const command of [["sync"], ["check"], ["cron", "list"]]) {
      expect(cli(1, ...command)).toMatch(/office\.yaml is not valid:\n {2}(packages\[\d+\]\.)?cron: must be a mapping of/);
    }
  }
}, 60_000);

test("a job's mistakes: registry and settings errors before the switch, a missing script after it, with sync exiting 1 naming it", () => {
  const { dir, cli, select } = fixture("cron-moments");
  const report = join(dir, "packages/report");
  const config = join(dir, "office.yaml");

  select(`  - name: report\n${cronEntry()}`);
  writePackage(join(report, "office.ts"), declaring([]));
  cli(0, "sync", "--packages");
  const synced = read(config);
  const before = installed(dir);

  writePackage(join(report, "office.ts"), declaring([{ name: "digest", schedule: "every tuesday", script: "scripts/digest.sh" }]));
  expect(cli(1, "sync", "--packages")).toContain("cron.jobs digest: schedule must be five UTC cron fields");
  expect(installed(dir)).toBe(before);

  write(join(dir, "outside.sh"), "true");
  writePackage(join(report, "office.ts"), declaring([{ name: "digest", schedule: "@daily", script: "../outside.sh" }]));
  expect(cli(1, "sync", "--packages")).toContain("cron.jobs digest: script: Expected a string matching the RegExp");
  expect(installed(dir)).toBe(before);

  writePackage(join(report, "office.ts"), declaring([]));
  write(config, synced.replace("{overrides:", "{jobs: {heartbeat: {schedule: '@hourly'}}, overrides:"));
  expect(cli(1, "sync", "--packages")).toContain("packages.cron.settings.jobs.heartbeat.script: is required");
  expect(installed(dir)).toBe(before);

  write(config, synced);
  writePackage(join(report, "office.ts"), declaring([{ name: "digest", schedule: "@daily", script: "scripts/absent.sh" }]));
  expect(cli(1, "sync", "--packages")).toContain("cron package.report.digest: scripts/absent.sh must be an existing regular script inside package report's folder");
  expect(installed(dir)).not.toBe(before);

  // An override naming a job no selected package declares, or one of a deselected package.
  writePackage(join(report, "office.ts"), declaring([]));
  write(config, synced.replace("{overrides: {", "{overrides: {package.report.nope: {enabled: false}, "));
  expect(cli(1, "cron", "list")).toContain("cron override package.report.nope: no selected package declares this job");
  expect(cli(1, "sync", "--packages")).toContain("cron override package.report.nope");
  write(config, synced.replace("  - name: report\n", "").replace("{overrides: {", "{overrides: {package.report.digest: {enabled: false}, "));
  expect(cli(1, "sync", "--packages")).toContain("cron override package.report.digest: no selected package declares this job");

  // A local package can't take the cron package's name.
  write(config, `${synced}`.replace("  - name: report\n", ""));
  writePackage(join(dir, "packages/cron/office.ts"), definitionText("{}"));
  expect(cli(1, "cron", "list")).toContain("built-in package cron conflicts with local packages/cron; rename one before syncing");
  rmSync(join(dir, "packages/cron"), { recursive: true });
  cli(0, "cron", "list");
}, 60_000);

test("a broken package stops a named run, of a package's job and of the office's own; the reference refresh then applies what sync recorded", () => {
  const f = fixture("cron-broken");
  const { dir, cli, probe, select } = f;
  const a = join(root, "cron-broken-repo");
  const job = "package.references.update";
  const module = join(dir, "packages/docs/office.ts");
  const checkout = join(dir, "references/docs");

  git(["init", "-qb", "main", a]);
  write(join(a, "document"), "A");
  commit(a);
  select(`  - name: docs\n  - name: cron\n    settings: {jobs: {mine: {schedule: '@daily', script: mine.sh}}, overrides: {package.office.upgrade-tools: {enabled: false}, package.opencode.upgrade: {enabled: false}}}\n`);
  write(join(dir, "mine.sh"), "echo mine >> mine-ran");
  writePackage(module, collector(a));
  cli(0, "sync");
  // Until office up sets the jobs' timers, they are check's only failures.
  expect(cli(1, "check").split("\n").filter(line => line.startsWith("FAIL ")).every(line => /^FAIL package cron: .*\.timer is missing \(run office up\)$/.test(line))).toBe(true);

  // Every command loads every package: with docs broken, neither job runs.
  writePackage(module, `${marker} throw Error("broken docs");`);
  rmSync(probe, { force: true });
  write(join(a, "document"), "advanced A");
  const advanced = commit(a);

  for (const id of [job, "office.mine"]) {
    expect(cli(1, "cron", "run", id)).toContain("broken docs");
  }
  expect(existsSync(join(dir, "mine-ran"))).toBe(false);
  expect(git(["rev-parse", "HEAD"], checkout)).not.toBe(advanced);

  // A definition that imports but whose setup throws, after writing a marker that shows it ran, stops them too.
  writePackage(module, definitionText(String.raw`{setup: () => Effect.sync(() => appendFileSync(process.env.PROBE, "set up\n")).pipe(Effect.andThen(Effect.fail(new PackageError({message: "docs setup broken"}))))}`, 'import {appendFileSync} from "node:fs";'));
  rmSync(probe, { force: true });

  for (const id of [job, "office.mine"]) {
    expect(cli(1, "cron", "run", id)).toContain("package docs: docs setup broken");
  }
  expect(read(probe)).toBe("set up\nset up\n");
  expect(existsSync(join(dir, "mine-ran"))).toBe(false);
  expect(git(["rev-parse", "HEAD"], checkout)).not.toBe(advanced);

  // Fixed, the job refreshes the checkout to the ref sync recorded.
  writePackage(module, collector(a));
  expect(cli(0, "cron", "run", job)).toContain("exited 0");
  expect(git(["rev-parse", "HEAD"], checkout)).toBe(advanced);
  expect(read(join(checkout, "document"))).toBe("advanced A");
}, 60_000);
