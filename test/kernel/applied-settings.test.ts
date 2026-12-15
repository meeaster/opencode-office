import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, realpathSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Option, Queue, Result, Schema, Stream } from "effect";
import { AppliedSettingsError, AppliedSettingsWatchError, appliedSettingsFile, canonicalJson, officeRootAt, officeRootOf, packageFolderOf, PackageFolderError, parseAppliedSnapshot, readAppliedSettings, readAppliedSettingsAs, readAppliedSnapshot, watchAppliedSettings, watchAppliedSettingsAs, watchPackageFolder } from "../../sdk/applied-settings.ts";
import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import { publishAppliedSettings, writeAppliedSnapshot } from "../../src/applied-settings.ts";
import { expectOfficeError, run, runExit, failureOf } from "../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-applied-settings-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const entry = (name: string, settings: Parameters<typeof writeAppliedSnapshot>[1][string]) => ({ entry: { name }, settings });

const snapshot = (office: string) => join(office, ".office/runtime/settings.json");

async function failure<A, E>(effect: Effect.Effect<A, E>): Promise<E> {
  const error = Exit.findErrorOption(await runExit(effect));

  if (Option.isNone(error)) {
    throw new Error("the effect succeeded");
  }

  return error.value;
}

/** The inotify watches this process holds on `folder`, so a test sees a watcher open and close. */
function watchesOn(folder: string): number {
  const inode = ` ino:${statSync(folder).ino.toString(16)} `;

  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === "anon_inode:inotify" ? readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").split("\n") : [];
    } catch {
      return [];
    }
  }).filter(line => line.startsWith("inotify ") && line.includes(inode)).length;
}

/** The next element a watch emits; the timeout only bounds a failing test. */
const next = <A>(queue: Queue.Queue<A>) => Queue.take(queue).pipe(Effect.timeout("3 seconds"));

test("a bound reader rejects absolute, escaping and non-normalized asset paths before walking parents", async () => {
  symlinkSync(join(import.meta.dir, "../../node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), '{"office":{"format":1}}');
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../sdk/applied-settings.ts")],
    target: "bun", external: ["effect"],
  });
  const reader = await build.outputs[0].text();
  async function load(assets: string) {
    const file = join(dir, `reader-${encodeURIComponent(assets)}.mjs`);
    writeFileSync(file, `const __officeBinding = ${JSON.stringify({ package: "demo", assets })};\n` + reader);
    const bound: { appliedSettingsFile: typeof appliedSettingsFile; packageFolderOf: typeof packageFolderOf; readAppliedSettings: typeof readAppliedSettings } = await import(file);
    return bound;
  }

  // If the reader inspects the symlink before rejecting the spelling, it reports the link instead.
  symlinkSync(dir, join(dir, "link"));
  for (const assets of ["", ".", "..", "../sibling", "/outside", "a/../b", "./b", "link//b", "a/", String.raw`a\b`, "a\0b"]) {
    const bound = await load(assets);
    expect(await failure(bound.appliedSettingsFile(dir))).toMatchObject({
      problem: "redirected-snapshot", path: dir, message: "Bound assets must be a normalized relative path inside the office",
    });
    expect((await failure(bound.packageFolderOf(dir, "demo"))).message).toContain("normalized relative path");
  }

  await run(writeAppliedSnapshot(dir, { demo: { generation: "live" } }));
  const retained = ".office/retained/demo";
  mkdirSync(join(dir, retained), { recursive: true });
  writeFileSync(join(dir, retained, "settings.json"), JSON.stringify({ packages: { demo: { generation: "retained" } } }));
  expect(await run((await load(retained)).readAppliedSettings(dir, "demo"))).toEqual({ generation: "retained" });
});

test("publishing writes sorted entries by rename, and only when the bytes change", async () => {
  const file = snapshot(dir);

  expect(await run(publishAppliedSettings({ dir }, [entry("zed", { a: 1 }), entry("alpha", {})]))).toEqual([`wrote .office/runtime/settings.json`]);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).packages)).toEqual(["alpha", "zed"]);
  const inode = statSync(file).ino;

  expect(await run(publishAppliedSettings({ dir }, [entry("alpha", {}), entry("zed", { a: 1 })]))).toEqual([]);
  expect(statSync(file).ino).toBe(inode);
  expect(await run(readAppliedSettings(dir, "zed"))).toEqual({ a: 1 });
  expect([...(await run(readAppliedSnapshot(dir))).keys()]).toEqual(["alpha", "zed"]);
  await run(publishAppliedSettings({ dir }, [entry("zed", { a: 2 })]));
  expect(statSync(file).ino).not.toBe(inode);
});

test("a read fails with a missing snapshot, a malformed one, an unreadable one and a missing package apart, and takes no inherited key", async () => {
  const file = snapshot(dir);

  const missing = await failure(readAppliedSettings(dir, "demo"));

  expect(missing).toBeInstanceOf(AppliedSettingsError);
  expect(missing).toMatchObject({ problem: "missing-snapshot", path: file, message: `no applied settings at ${file}; office sync publishes them once every selected package loads` });
  mkdirSync(join(dir, ".office/runtime"), { recursive: true });

  for (const [text, why] of [
    ["{", "it isn't JSON"],
    ["[]", `it must be an object with a "packages" object`],
    ['{"packages": []}', `it must be an object with a "packages" object`],
    ['{"packages": {"demo": 3}}', "package demo's settings must be an object"],
    ['{"packages": {"demo": {"port": 1e999}}}', "package demo's settings hold a number too large for JSON"],
    ['{"packages": {"other": {"n": [-1e400]}}, "demo": {}}', "package other's settings hold a number too large for JSON"],
  ]) {
    writeFileSync(file, text);
    expect(await failure(readAppliedSettings(dir, "demo"))).toMatchObject({ problem: "malformed-snapshot", path: file, message: `${file} is malformed: ${why}; run office sync to publish it again` });
  }

  writeFileSync(file, '{"packages": {"demo": {}}}');

  for (const name of ["other", "__proto__", "constructor", "toString"]) {
    expect(await failure(readAppliedSettings(dir, name))).toMatchObject({ problem: "missing-package", path: file, message: `${file} has no settings for package ${name}: the office's last complete sync didn't select it` });
  }

  // Root reads any file, so only another user sees the refusal.
  if (process.getuid?.() !== 0) {
    chmodSync(file, 0o000);
    const error = await failure(readAppliedSettings(dir, "demo"));

    expect(error).toMatchObject({ problem: "unreadable-snapshot", path: file });
    expect(error.message).toStartWith(`${file} can't be read: `);
    chmodSync(file, 0o644);
  }
});

test("parsing a snapshot gives every entry, or a malformed result that doesn't quote it", () => {
  const sentinel = "sentinel-of-another-package";
  const parsed = parseAppliedSnapshot('{"packages": {"demo": {"port": 1, "__proto__": {"x": 1}}, "other": {}}, "extra": 1e999}', "/office/settings.json");

  expect(Result.isSuccess(parsed) && [...parsed.success.keys()]).toEqual(["demo", "other"]);
  expect(Result.isSuccess(parsed) && Object.keys(parsed.success.get("demo") ?? {})).toEqual(["port", "__proto__"]);

  const malformed = parseAppliedSnapshot(`{"packages": {"other": {"token": "${sentinel}"}, "demo": {,}}}`, "/office/settings.json");

  expect(Result.isFailure(malformed) && malformed.failure).toBeInstanceOf(AppliedSettingsError);
  expect(Result.isFailure(malformed) && malformed.failure.message).toBe("/office/settings.json is malformed: it isn't JSON; run office sync to publish it again");
  expect(JSON.stringify(malformed)).not.toContain(sentinel);
});

test("a package's settings read with its own schema are typed, with the schema's defaults, and a mismatch names every key", async () => {
  const Settings = Schema.Struct({
    port: Schema.Number,
    host: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("localhost"))),
    name: Schema.String,
  });

  await run(writeAppliedSnapshot(dir, { demo: { port: 1, name: "n", unused: true }, other: { port: "x" } }));
  const settings: { readonly port: number; readonly host: string; readonly name: string } = await run(readAppliedSettingsAs(dir, "demo", Settings));

  expect(settings).toEqual({ port: 1, host: "localhost", name: "n" });

  const mismatch = await failure(readAppliedSettingsAs(dir, "other", Settings));

  expect(mismatch._tag).toBe("SchemaError");
  expect(mismatch.message).toBe(`Expected number\n  at ["port"]\nMissing key\n  at ["name"]`);
  expect(await failure(readAppliedSettingsAs(dir, "absent", Settings))).toMatchObject({ problem: "missing-package" });
});

test("settings compare by value, and the same values always give the same bytes", async () => {
  const file = snapshot(dir);

  expect(canonicalJson({ b: { y: [2, 1], x: -0 }, a: 1.0 })).toBe(canonicalJson({ a: 1, b: { x: 0, y: [2, 1] } }));
  expect(canonicalJson({ y: [1, 2] })).not.toBe(canonicalJson({ y: [2, 1] }));
  expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow();

  const input = { demo: { nested: { z: 1, a: [{ d: 1, c: 2 }] } } };

  await run(writeAppliedSnapshot(dir, input));
  const bytes = readFileSync(file, "utf8");

  // The input isn't reordered, and the reordered input writes nothing.
  expect(Object.keys(input.demo.nested)).toEqual(["z", "a"]);
  expect(await run(writeAppliedSnapshot(dir, { demo: { nested: { a: [{ c: 2, d: 1 }], z: 1 } } }))).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(bytes);
  expect(bytes.indexOf('"a"')).toBeLessThan(bytes.indexOf('"z"'));
});

test("a snapshot reached through a link is neither read nor written, whichever office it leads to", async () => {
  const [a, b] = [join(dir, "a"), join(dir, "b")];

  for (const office of [a, b]) {
    mkdirSync(office);
  }
  await run(writeAppliedSnapshot(b, { demo: { from: "b" } }));
  const before = readFileSync(snapshot(b), "utf8");

  const refused = async (office: string, through: string, what: string) => {
    expect(await failure(readAppliedSettings(office, "demo"))).toMatchObject({ problem: "redirected-snapshot", path: snapshot(office), message: `${through} is a link or not a ${what}, so the office's applied settings aren't read or written through it; move it aside and run office sync` });
    expect(await failure(appliedSettingsFile(office))).toMatchObject({ problem: "redirected-snapshot" });
    expectOfficeError(await failureOf(writeAppliedSnapshot(office, { demo: { from: office } })), "is a link");
    expect(readFileSync(snapshot(b), "utf8")).toBe(before);
  };

  // A's runtime folder, then A's .office, then A's file, each leading into B.
  mkdirSync(join(a, ".office"));
  symlinkSync(join(b, ".office/runtime"), join(a, ".office/runtime"), "dir");
  await refused(a, join(a, ".office/runtime"), "folder");
  rmSync(join(a, ".office"), { recursive: true });
  symlinkSync(join(b, ".office"), join(a, ".office"), "dir");
  await refused(a, join(a, ".office"), "folder");
  rmSync(join(a, ".office"));
  mkdirSync(join(a, ".office/runtime"), { recursive: true });
  symlinkSync(snapshot(b), snapshot(a));
  await refused(a, snapshot(a), "regular file");

  // And the other way: B led into A.
  rmSync(join(a, ".office"), { recursive: true });
  await run(writeAppliedSnapshot(a, { demo: { from: "a" } }));
  const aBytes = readFileSync(snapshot(a), "utf8");

  rmSync(join(b, ".office/runtime"), { recursive: true });
  symlinkSync(join(a, ".office/runtime"), join(b, ".office/runtime"), "dir");
  expect(await failure(readAppliedSettings(b, "demo"))).toMatchObject({ problem: "redirected-snapshot" });
  expectOfficeError(await failureOf(writeAppliedSnapshot(b, { demo: { from: "b" } })), "is a link");
  expect(readFileSync(snapshot(a), "utf8")).toBe(aBytes);
});

test("the office of a package is found from its real folder, not the working folder", async () => {
  const office = join(dir, "office");
  const pkg = join(office, ".office/packages/demo");

  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(office, "package.json"), '{"office":{"format":1}}');
  writeFileSync(join(pkg, "package.json"), '{"office":{"format":2}}');
  writeFileSync(join(office, "office.ts"), "throw new Error()");
  // A link elsewhere, such as an OpenCode plugin link, resolves to the package's own office.
  mkdirSync(join(dir, "elsewhere"));
  writeFileSync(join(dir, "elsewhere/package.json"), '{"office":{"format":1}}');
  symlinkSync(pkg, join(dir, "elsewhere/demo"));

  expect(await run(officeRootOf(join(dir, "elsewhere/demo")))).toBe(office);
  expect(await run(officeRootAt(join(dir, "elsewhere/demo")))).toEqual(Option.some(join(dir, "elsewhere")));
  expect(await run(officeRootAt(join(dir, "elsewhere/demo/not-yet-created")))).toEqual(Option.some(join(dir, "elsewhere")));

  // Neither the temporary folder nor anything above it is an office.
  mkdirSync(join(dir, "loose"));
  expect(await run(officeRootAt(join(dir, "loose")))).toEqual(Option.none());
  const noOffice = await failure(officeRootOf(join(dir, "loose")));

  expect(noOffice).toBeInstanceOf(PackageFolderError);
  expect(noOffice).toMatchObject({ path: join(dir, "loose"), message: `no package.json marked office.format: 1 above ${join(dir, "loose")}` });
  expect((await failure(officeRootOf(join(dir, "absent")))).message).toStartWith(`${join(dir, "absent")} can't be resolved: `);
});

test("a plugin finds its package's folder: a local package's through sync's link into packages/, a delivered plugin's installed copy", async () => {
  const office = join(realpathSync(dir), "office");
  const local = join(office, "packages/demo");
  const plugins = join(office, ".opencode/plugins");

  mkdirSync(join(local, "extensions/server"), { recursive: true });
  mkdirSync(join(office, ".office/packages/pulled"), { recursive: true });
  mkdirSync(join(plugins, "pulled"), { recursive: true });
  writeFileSync(join(office, "package.json"), '{"office":{"format":1}}');
  symlinkSync("../../packages/demo/extensions/server", join(plugins, "demo"));

  expect(await run(packageFolderOf(join(plugins, "demo"), "demo"))).toBe(local);
  expect(await run(packageFolderOf(join(local, "extensions/server"), "demo"))).toBe(local);
  expect(await run(packageFolderOf(join(plugins, "pulled"), "pulled"))).toBe(join(office, ".office/packages/pulled"));

  // A delivered folder of a package not installed, and a plugin with no office above it.
  mkdirSync(join(plugins, "gone"));
  const missing = await failure(packageFolderOf(join(plugins, "gone"), "gone"));

  expect(missing).toBeInstanceOf(PackageFolderError);
  expect(missing).toMatchObject({ path: join(office, ".office/packages/gone"), message: `package gone's folder ${join(office, ".office/packages/gone")} isn't there; run office sync` });
  mkdirSync(join(dir, "loose"));
  const loose = await failure(packageFolderOf(join(dir, "loose"), "loose"));

  expect(loose).toBeInstanceOf(PackageFolderError);
  expect(loose.message).toBe(`no package.json marked office.format: 1 above ${join(realpathSync(dir), "loose")}`);
});

/** Runs a package's settings watch into a queue for the test's scope. */
const watching = (office: string, name: string) => Effect.gen(function* () {
  const seen = yield* Queue.unbounded<Result.Result<AppliedSettings, AppliedSettingsError>>();

  yield* watchAppliedSettings(office, name).pipe(Stream.runForEach(result => Queue.offer(seen, result)), Effect.forkScoped({ startImmediately: true }));

  return seen;
});

const settingsOf = (result: Result.Result<AppliedSettings, AppliedSettingsError>) => Result.isSuccess(result) ? result.success : result.failure.problem;

test("a watch starts with its package's settings, then emits each change once across replacement by rename, and nothing for another package's or the same values", async () => {
  const runtime = join(dir, ".office/runtime");

  await run(publishAppliedSettings({ dir }, [entry("demo", { port: 1, nested: { a: 1, b: 2 } }), entry("other", { x: 1 })]));

  await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* watching(dir, "demo");

    expect(settingsOf(yield* next(seen))).toEqual({ port: 1, nested: { a: 1, b: 2 } });
    expect(watchesOn(runtime)).toBe(1);

    // Another package's change, the same values in another key order, an unrelated file. Had any
    // of them emitted, its element would come before the next change's.
    yield* publishAppliedSettings({ dir }, [entry("demo", { nested: { b: 2, a: 1 }, port: 1 }), entry("other", { x: 2 })]);
    writeFileSync(join(runtime, "settings.json.new"), "{}");
    renameSync(join(runtime, "settings.json"), join(runtime, "settings.json.old"));
    writeFileSync(join(runtime, "settings.json"), `{"packages": {"other": {"x": 2}, "demo": {"nested": {"b": 2, "a": 1}, "port": 1}}}`);
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 2 }), entry("other", { x: 2 })]);
    expect(settingsOf(yield* next(seen))).toEqual({ port: 2 });

    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 3 }), entry("other", { x: 3 })]);
    expect(settingsOf(yield* next(seen))).toEqual({ port: 3 });
  })));

  // Closing the scope closed the watcher.
  expect(watchesOn(runtime)).toBe(0);
});

test("a failed read is an element that keeps the watch and its last settings, so an entry back unchanged emits nothing", async () => {
  await run(publishAppliedSettings({ dir }, [entry("demo", { port: 1 }), entry("other", {})]));

  await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* watching(dir, "demo");

    expect(settingsOf(yield* next(seen))).toEqual({ port: 1 });

    // Withdrawn, then back with the last values, then changed: failures, then only the change.
    yield* publishAppliedSettings({ dir }, [entry("other", {})]);
    expect(settingsOf(yield* next(seen))).toBe("missing-package");
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 1 }), entry("other", {})]);
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 2 }), entry("other", {})]);
    let element = yield* next(seen);

    while (Result.isFailure(element)) {
      expect(element.failure.problem).toBe("missing-package");
      element = yield* next(seen);
    }

    expect(element.success).toEqual({ port: 2 });
  })));
});

test("a watch that starts before its package is applied starts with the failure, then emits the first application", async () => {
  // As sync leaves it after a fetch failed: the folder, then a snapshot without the package.
  mkdirSync(join(dir, ".office/runtime"), { recursive: true });

  await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* watching(dir, "demo");
    const first = yield* next(seen);

    const unapplied = Result.isFailure(first) && first.failure;

    expect(unapplied).toBeInstanceOf(AppliedSettingsError);
    expect(unapplied).toMatchObject({ problem: "missing-snapshot" });
    yield* publishAppliedSettings({ dir }, [entry("other", {})]);
    expect(settingsOf(yield* next(seen))).toBe("missing-package");
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 3 }), entry("other", {})]);
    let element = yield* next(seen);

    while (Result.isFailure(element)) {
      element = yield* next(seen);
    }
    expect(element.success).toEqual({ port: 3 });
  })));
});

test("a watch ends with a failure when its folder can't be watched or is reached through a link, and makes nothing", async () => {
  const unsynced = join(dir, "unsynced");

  mkdirSync(unsynced);
  const unwatched = await failure(Stream.runDrain(watchAppliedSettings(unsynced, "demo")));

  expect(unwatched).toBeInstanceOf(AppliedSettingsWatchError);
  expect(unwatched).toMatchObject({ path: join(unsynced, ".office/runtime") });
  expect(unwatched.message).toStartWith(`can't watch ${join(unsynced, ".office/runtime")} for package demo's applied settings: `);
  expect(unwatched.message).toEndWith("; office sync makes it");
  expect(existsSync(join(unsynced, ".office"))).toBe(false);

  // Refused before watching: it would report the other office's syncs.
  const [a, b] = [join(dir, "a"), join(dir, "b")];

  await run(writeAppliedSnapshot(b, { demo: { from: "b" } }));
  mkdirSync(join(a, ".office"), { recursive: true });
  symlinkSync(join(b, ".office/runtime"), join(a, ".office/runtime"), "dir");
  const redirected = await failure(Stream.runDrain(watchAppliedSettings(a, "demo")));

  expect(redirected).toBeInstanceOf(AppliedSettingsError);
  expect(redirected).toMatchObject({ problem: "redirected-snapshot" });
  expect(watchesOn(join(b, ".office/runtime"))).toBe(0);
});

const Port = Schema.Struct({ port: Schema.Number });

test("a typed watch decodes each element with the package's schema; a mismatch is an element that keeps the watch, compared before decoding", async () => {
  await run(publishAppliedSettings({ dir }, [entry("demo", { port: 1, unused: true }), entry("other", {})]));

  await run(Effect.scoped(Effect.gen(function* () {
    const seen = yield* Queue.unbounded<Result.Result<{ readonly port: number }, AppliedSettingsError | Schema.SchemaError>>();

    yield* watchAppliedSettingsAs(dir, "demo", Port).pipe(Stream.runForEach(result => Queue.offer(seen, result)), Effect.forkScoped({ startImmediately: true }));
    expect(yield* next(seen)).toEqual(Result.succeed({ port: 1 }));

    // Undecodable, then the same undecodable entry again (nothing), then decodable again: the
    // mismatch is decoded with every issue, and the entry back at the last good values is a change from it.
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: "x" }), entry("other", {})]);
    const mismatch = yield* next(seen);

    expect(Result.isFailure(mismatch) && mismatch.failure._tag).toBe("SchemaError");
    expect(Result.isFailure(mismatch) && mismatch.failure.message).toBe(`Expected number\n  at ["port"]`);
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: "x" }), entry("other", { x: 1 })]);
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 1, unused: true }), entry("other", { x: 1 })]);
    expect(yield* next(seen)).toEqual(Result.succeed({ port: 1 }));

    // A failed read is an element too, and the watch goes on.
    yield* publishAppliedSettings({ dir }, [entry("other", {})]);
    const withdrawn = yield* next(seen);

    expect(Result.isFailure(withdrawn) && withdrawn.failure).toBeInstanceOf(AppliedSettingsError);
    expect(Result.isFailure(withdrawn) && withdrawn.failure).toMatchObject({ problem: "missing-package" });
    yield* publishAppliedSettings({ dir }, [entry("demo", { port: 2 }), entry("other", {})]);
    let element = yield* next(seen);

    while (Result.isFailure(element)) {
      element = yield* next(seen);
    }
    expect(element.success).toEqual({ port: 2 });
  })));
});

test("a package folder watch emits each replacement of its folder by rename, and closes with its scope", async () => {
  const parent = join(dir, ".office/packages");

  const replace = (name: string) => {
    mkdirSync(join(parent, `${name}.new`));
    renameSync(join(parent, name), join(parent, `${name}.old`));
    renameSync(join(parent, `${name}.new`), join(parent, name));
    rmSync(join(parent, `${name}.old`), { recursive: true });
  };

  for (const name of ["demo", "other"]) {
    mkdirSync(join(parent, name), { recursive: true });
  }

  await run(Effect.scoped(Effect.gen(function* () {
    const replaced = yield* Queue.unbounded<void>();

    // Started at once, so the watch is on before the folder is replaced.
    yield* watchPackageFolder(dir, "demo").pipe(Stream.runForEach(() => Queue.offer(replaced, undefined)), Effect.forkScoped({ startImmediately: true }));
    expect(watchesOn(parent)).toBe(1);
    // The folder there when it started isn't a replacement.
    expect(yield* Queue.size(replaced)).toBe(0);
    replace("other");
    replace("demo");
    yield* next(replaced);
    replace("demo");
    yield* next(replaced);
  })));

  expect(watchesOn(parent)).toBe(0);
  const unwatched = await failure(Stream.runDrain(watchPackageFolder(join(dir, "unsynced"), "demo")));

  expect(unwatched).toBeInstanceOf(AppliedSettingsWatchError);
  expect(unwatched).toMatchObject({ path: join(dir, "unsynced/.office/packages") });
  expect(unwatched.message).toStartWith(`can't watch ${join(dir, "unsynced/.office/packages")} for package demo's replacement: `);
});
