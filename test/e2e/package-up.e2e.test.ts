// A package's `up` and `host.timers` in the compiled office: when `up` functions run, what a broken
// package or a throwing `up` stops, the gathering the finishing readers hand to `up`, and the
// office's name and mode in a command. systemd and Docker are fakes that record their calls.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import type { DefinitionFixture } from "../support/package-definition.fixture.ts";
import { applyOfficeTools, builtinTools, definitionText, fakeRegistry, writePackage } from "../support/test-package.ts";

const { exe, write, read, fixture } = definitionFixture({ second: false, initialize: false });

const fs = 'import {appendFileSync, rmSync, writeFileSync} from "node:fs"; import {join} from "node:path";';

/** Fakes that record each call, in one log, to $HOME/calls; Docker fails `compose … up` while $HOME/compose-fails exists. */
function rig(f: DefinitionFixture) {
  write(join(f.home, "bin/docker"), '#!/bin/sh\necho "docker $*" >> "$HOME/calls"\ncase "$*" in *" up -d"*) [ -f "$HOME/compose-fails" ] && exit 1;; esac\nexit 0\n', 0o755);
  write(join(f.home, "bin/systemctl"), '#!/bin/sh\necho "systemctl $*" >> "$HOME/calls"\nexit 0\n', 0o755);
  // `mise outdated --json` finds nothing to move.
  write(join(f.home, "bin/mise"), `#!/bin/sh\n${fakeRegistry}if [ "$1" = --version ]; then echo 2026.11.7; else echo "{}"; fi\n`, 0o755);
}

/** An office ready for up: a server nothing answers at, its state in the office, the server password up needs, and the built-ins' shared tools applied. */
async function hostMode(f: DefinitionFixture, entries: string, state = join(f.dir, "state")) {
  const initial = read(join(f.dir, "office.yaml"));

  write(join(f.dir, "office.yaml"), `${initial.replace(/^opencode:\n {2}mode: host\n {2}url: \S+\n/m, "opencode: { mode: host, url: 'http://127.0.0.1:1' }\n")}${entries}state: ${state}\n`);
  write(join(state, "secrets.env"), "OPENCODE_PASSWORD=fixture-only\n");
  await applyOfficeTools(state, builtinTools);
}

const calls = (f: DefinitionFixture) => existsSync(join(f.home, "calls")) ? read(join(f.home, "calls")).split("\n").filter(Boolean) : [];

/** The installed units but the cron package's, which up installs for the office package's jobs. */
const units = (f: DefinitionFixture) => existsSync(join(f.home, "units")) ? readdirSync(join(f.home, "units")).filter(file => !file.includes("-cron-")).sort() : [];

/** A package whose `up` sets one or two timers and writes a marker with the mode, whose `down` clears them, whose `check` reports inactive ones, and whose command prints the office's mode and name. */
const notes = definitionText(`{
  settings: Schema.Struct({two: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))), at: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("*-*-* 06:00:00 UTC")))}),
  setup: () => Effect.sync(() => appendFileSync(join(process.env.HOME, "counter"), "notes setup\\n")),
  up: ({office, settings, host}) => Effect.gen(function* () {
    writeFileSync(join(office.dir, "notes-up"), office.mode);
    return ["up as " + office.name, ...yield* host.timers.set([{id: "a", calendar: settings.at, run: ["notes", "say", "100%", "$HOME"]}, ...(settings.two ? [{id: "b", calendar: "*-*-* 07:00:00 UTC", run: ["notes"]}] : [])])];
  }),
  down: ({office, host}) => Effect.gen(function* () { rmSync(join(office.dir, "notes-up"), {force: true}); return ["marker removed", ...yield* host.timers.clear()]; }),
  check: ({host}) => host.timers.status().pipe(Effect.map(timers => timers.flatMap(t => t.active ? [] : [{level: "warning", message: t.id + " inactive at " + t.calendar}]))),
  commands: {"notes mode": {summary: "Print the mode", run: ({office}) => Effect.sync(() => console.log(office.mode + " " + office.name))}},
}`, fs);

const other = definitionText('{up: ({host}) => host.timers.set([{id: "x", calendar: "Mon *-*-* 05:00:00 UTC", run: ["other"]}])}');

test("up functions run last and set their own timers; a second up changes them; check reads them; down clears only the caller's; a command gets the mode", async () => {
  const f = fixture("timers");
  rig(f);
  writePackage(join(f.dir, "packages/notes/office.ts"), notes);
  writePackage(join(f.dir, "packages/other/office.ts"), other);
  await hostMode(f, "  - name: notes\n  - name: other\n");
  f.cli(0, "sync", "--packages");
  rmSync(join(f.home, "counter"));

  const first = f.cli(0, "up");
  expect(first).toContain("package notes: up as timers");
  expect(first).toContain("package notes: timer office-timers-notes-a: *-*-* 06:00:00 UTC, a");
  expect(read(join(f.dir, "notes-up"))).toBe("host");
  expect(units(f)).toEqual(["a", "b"].flatMap(id => [`office-timers-notes-${id}.service`, `office-timers-notes-${id}.timer`]).concat(["office-timers-other-x.service", "office-timers-other-x.timer"]));
  expect(read(join(f.home, "units/office-timers-notes-a.service"))).toContain(`"--office" "${f.dir}" "notes" "say" "100%%" "$$HOME"\n`);
  // One gathering: setup ran once. The office's own work came first: Compose started before any timer was enabled.
  expect(read(join(f.home, "counter"))).toBe("notes setup\n");
  const log = calls(f);
  expect(log.findIndex(line => / up -d /.test(line))).toBeLessThan(log.findIndex(line => line.includes("enable --now office-timers-notes-a.timer")));

  write(join(f.dir, "office.yaml"), read(join(f.dir, "office.yaml")).replace("  - name: notes\n", "  - name: notes\n    settings: {two: false, at: 'Tue *-*-* 08:00:00 UTC'}\n"));
  f.cli(0, "up");
  expect(units(f)).toEqual(["office-timers-notes-a.service", "office-timers-notes-a.timer", "office-timers-other-x.service", "office-timers-other-x.timer"]);
  expect(read(join(f.home, "units/office-timers-notes-a.timer"))).toContain("\nOnCalendar=Tue *-*-* 08:00:00 UTC\nPersistent=true\n");

  // The fake reports every timer inactive, as one stopped by hand.
  expect(f.cli(1, "check")).toMatch(/^WARN package notes: a inactive at Tue \*-\*-\* 08:00:00 UTC$/m);

  const others = read(join(f.home, "units/office-timers-other-x.timer"));
  const down = f.cli(0, "down");
  expect(down).toContain("package notes: marker removed");
  expect(down).toMatch(/^package notes: removed office-timers-notes-a\.(timer|service), office-timers-notes-a\.(timer|service)$/m);
  expect(existsSync(join(f.dir, "notes-up"))).toBe(false);
  expect(units(f)).toEqual(["office-timers-other-x.service", "office-timers-other-x.timer"]);
  expect(read(join(f.home, "units/office-timers-other-x.timer"))).toBe(others);

  expect(f.cli(0, "notes", "mode")).toBe("host timers\n");
  write(join(f.dir, "office.yaml"), read(join(f.dir, "office.yaml")).replace(/^opencode: .*$/m, "opencode: { mode: host, managed: true, url: 'http://127.0.0.1:1' }"));
  expect(f.cli(0, "notes", "mode")).toBe("managed-host timers\n");
}, 60_000);

const markingDefinition = (name: string) => definitionText(`{up: ({office}) => Effect.sync(() => { writeFileSync(join(office.dir, "${name}-up"), ""); })}`, fs);

test("a package that doesn't load stops up before anything starts; an up that throws stops the later ones and leaves what started", async () => {
  const f = fixture("stops");
  rig(f);
  writePackage(join(f.dir, "packages/first/office.ts"), markingDefinition("first"));
  writePackage(join(f.dir, "packages/thrower/office.ts"), definitionText('{up: () => Effect.fail(new PackageError({message: "up boom"}))}'));
  writePackage(join(f.dir, "packages/after/office.ts"), markingDefinition("after"));
  await hostMode(f, "  - name: first\n  - name: thrower\n  - name: after\n");
  f.cli(0, "sync", "--packages");

  const thrown = f.cli(1, "up");
  expect(thrown).toContain("package thrower: its up failed: up boom");
  expect(existsSync(join(f.dir, "first-up"))).toBe(true);
  expect(existsSync(join(f.dir, "after-up"))).toBe(false);
  expect(calls(f).some(line => / up -d /.test(line))).toBe(true);
  expect(calls(f).some(line => / (down|stop|rm) /.test(line))).toBe(false);

  rmSync(join(f.dir, "first-up"));
  rmSync(join(f.home, "calls"));
  writePackage(join(f.dir, "packages/thrower/office.ts"), definitionText('{setup: () => Effect.fail(new PackageError({message: "setup boom"}))}'));
  const broken = f.cli(1, "up");
  expect(broken).toContain("packages didn't load, so nothing was started");
  expect(broken).toContain("setup boom");
  expect(broken).toContain("thrower");
  expect(calls(f)).toEqual([]);
  expect(existsSync(join(f.dir, "first-up"))).toBe(false);
}, 60_000);

test("the readers that finish setup and refresh gather once and hand that gathering to up", async () => {
  const f = fixture("finishing");
  rig(f);
  const counted = definitionText(`{setup: () => Effect.sync(() => appendFileSync(join(process.env.HOME, "counter"), "setup\\n")), up: ({office}) => Effect.sync(() => { appendFileSync(join(office.dir, "up-ran"), "up\\n"); })}`, fs);
  writePackage(join(f.dir, "packages/counted/office.ts"), counted);
  write(join(f.dir, "office.yaml"), read(join(f.dir, "office.yaml")).replace(/\ntools:\n(?: {2}.*\n)+/, "\ntools:\n  sfw: { enabled: false }\n") + "  - name: counted\nstate: ./state\n");
  write(join(f.dir, "state/secrets.env"), "OPENCODE_PASSWORD=fixture-only\n");
  await applyOfficeTools(join(f.dir, "state"), builtinTools);
  rmSync(join(f.dir, "mise.toml"), { force: true });
  f.cli(0, "sync", "--packages");
  // An Executor that answers health and accepts the saved key.
  const executor = Bun.serve({ port: 0, fetch: request => new URL(request.url).pathname === "/api/context" ? Response.json({ organization: "org" }) : new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("no", { status: 500 }) });
  write(join(f.dir, "state/office-executor.env"), "EXECUTOR_TOKEN=fixture\nEXECUTOR_ORGANIZATION=org\n");

  const counts = async (args: Array<string>) => {
    rmSync(join(f.home, "counter"), { force: true });
    rmSync(join(f.dir, "up-ran"), { force: true });
    const child = Bun.spawn([exe, ...args], { cwd: f.dir, env: { ...f.env, EXECUTOR_PORT: String(executor.port) }, stdout: "pipe", stderr: "pipe" });
    const output = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])).slice(0, 2).join("");

    return { counter: existsSync(join(f.home, "counter")) ? read(join(f.home, "counter")) : output, up: existsSync(join(f.dir, "up-ran")) ? read(join(f.dir, "up-ran")) : output };
  };

  try {
    // Each finishing reader goes on to deploy apps and check, which this Executor can't answer: only the counts matter.
    expect(await counts(["--package-reader", f.dir, "--finish-setup", f.dir, "", "", ""])).toEqual({ counter: "setup\n", up: "up\n" });
    expect(await counts(["--package-reader", f.dir, "--finish-refresh", f.dir, ""])).toEqual({ counter: "setup\n", up: "up\n" });
  } finally {
    await executor.stop(true);
  }
}, 90_000);

/** The files under `dir` whose bytes contain `text`. */
const holding = (dir: string, text: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && readFileSync(join(entry.parentPath, entry.name)).includes(text))
  .map(entry => join(entry.parentPath, entry.name));

test("up gives sessions Executor's address but never its key, which office executor token writes exactly, for a pipe, with packages that fail to load", async () => {
  const f = fixture("executor-key");
  rig(f);
  const state = join(f.home, "state");
  const key = `fixture-key-${crypto.randomUUID()}`;
  const trace = join(f.home, "trace.jsonl");

  await hostMode(f, "", state);
  write(join(state, "office-executor.env"), `EXECUTOR_TOKEN=${key}\nEXECUTOR_ORGANIZATION=org\n`);
  f.cli(0, "sync", "--packages");

  const office = (...args: Array<string>) => {
    const result = Bun.spawnSync([exe, "--office", f.dir, ...args], { cwd: f.dir, env: { ...f.env, OFFICE_TRACE: trace } });

    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  const up = office("up");
  expect(up.status, up.stderr).toBe(0);
  expect(read(join(f.dir, ".opencode/office-executor.url"))).toMatch(/^http:\/\/localhost:\d+\n$/);
  expect(existsSync(join(f.dir, ".opencode/office-executor.token"))).toBe(false);
  expect(holding(f.dir, key)).toEqual([]);

  // Packages that don't load don't stop it: it reads only the office's state.
  writePackage(join(f.dir, "packages/thrower/office.ts"), definitionText('{setup: () => Effect.fail(new PackageError({message: "setup boom"}))}'));
  write(join(f.dir, "office.yaml"), read(join(f.dir, "office.yaml")).replace(`state: ${state}\n`, `  - name: thrower\nstate: ${state}\n`));
  const token = office("executor", "token");
  expect(token).toEqual({ status: 0, stdout: key, stderr: "" });

  const terminal = Bun.spawnSync(["/usr/bin/script", "-qec", `${exe} --office ${f.dir} executor token`, "/dev/null"], { cwd: f.dir, env: f.env });
  expect(terminal.exitCode).toBe(1);
  expect(terminal.stdout.toString()).toContain("for a program to read");
  expect(terminal.stdout.toString()).not.toContain(key);

  // The trace of every run above, up's output and the refusals never hold it.
  expect(`${up.stdout}${up.stderr}${read(trace)}`).not.toContain(key);
  rmSync(join(state, "office-executor.env"));
  expect(office("executor", "token")).toEqual({ status: 1, stdout: "", stderr: expect.stringContaining("no Executor token") });
}, 60_000);
