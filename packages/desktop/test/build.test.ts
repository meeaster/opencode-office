import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { PackageError } from "@office/core/sdk";
import { run } from "../../../test/support/effect.ts";
import { build, open, uninstall } from "../build.ts";
import { workspace } from "../build-workspace.ts";
import { powershell, target } from "../build-windows.ts";
import definition from "../office.ts";
import { cargoXwin, toolchain } from "../toolchain.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

/** Stand-in executables for `names` in `folder`, and one non-executable file. */
const executables = Effect.fnUntraced(function* (folder: string, names: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(folder, { recursive: true });
  for (const name of names) {
    yield* fs.writeFileString(join(folder, name), "#!/bin/sh\n", { mode: 0o755 });
  }
  yield* fs.writeFileString(join(folder, "llvm-rc"), "", { mode: 0o644, flag: "a" });
});

/** The office in `dir` with cargo-xwin applied at `version` from `tools`: the folder holding its executable. */
const applyCargoXwin = Effect.fnUntraced(function* (dir: string, version: string) {
  const fs = yield* FileSystem.FileSystem;
  const tools = join(dir, "state/tools");
  const generation = join(tools, "generations/1");
  const bin = join(tools, "managed/cargo-xwin");
  const script = "#!/bin/sh\n";
  const sha256 = `sha256:${createHash("sha256").update(script).digest("hex")}`;
  yield* fs.makeDirectory(generation, { recursive: true });
  yield* fs.makeDirectory(bin, { recursive: true });
  yield* fs.makeDirectory(join(dir, ".office/runtime"), { recursive: true });
  yield* fs.writeFileString(join(bin, "cargo-xwin"), script, { mode: 0o755 });
  yield* fs.writeFileString(join(generation, "applied.json"), JSON.stringify({
    tools: { [cargoXwin.name]: { version, identity: sha256, names: [cargoXwin.name], bin: { "cargo-xwin": { path: join(bin, "cargo-xwin"), sha256 } } } }, highest: {},
  }));
  yield* fs.symlink(generation, join(tools, "current"));
  yield* fs.writeFileString(join(dir, ".office/runtime/tools.json"), JSON.stringify({ mode: "host", tools }));
  return bin;
});

test("the preflight names everything the build lacks in one failure, and how to add each", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const folder = join(dir, "bin");
  yield* executables(folder, ["cargo", "llvm-ar"]);
  const failure = (yield* Effect.flip(toolchain(dir, folder)));
  expect(failure).toEqual(new PackageError({ message: "Office Desktop can't build on this machine: "
    + "rustup not on PATH: add a rust = \"<version>\" line under [tools] in the office's machine.mise.toml (tested with 1.100.1) and run office up; "
    + "clang, llvm-rc not on PATH or in /usr/lib/llvm-18/bin: set the desktop setting system_llvm to true and run office setup (Ubuntu 24.04 under WSL), or install LLVM 18 yourself; "
    + "cargo-xwin isn't installed for this office yet: office up installs it, then builds Desktop" }));
  yield* executables(folder, ["rustup", "clang"]);
  yield* fs.chmod(join(folder, "llvm-rc"), 0o755);
  yield* applyCargoXwin(dir, "0.24.1");
  expect((yield* Effect.flip(toolchain(dir, folder))).message).toBe("Office Desktop can't build on this machine: cargo-xwin 0.24.1 is below the 0.24.2 Desktop needs: run office up --upgrade");
}))));

test("sync only writes the connection, and up builds, starting with the preflight", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const machineData = join(dir, "data");
  const refuse = () => Effect.die("unexpected exclusion change");
  const inputs = { office: { dir, name: "sample", launcher: "office" }, machineData, settings: { port: 4000, system_llvm: false }, entries: () => [], exclude: refuse, updateExcluded: refuse };
  const host = { timers: { set: refuse, clear: refuse, status: refuse } };
  // Any process, cargo included, dies the test: sync spawns none, and up stops at its preflight first.
  const fake = ChildProcessSpawner.make(command => Effect.die(`unexpected process: ${ChildProcess.isStandardCommand(command) ? command.command : "pipeline"}`));
  yield* Effect.gen(function* () {
    yield* definition.sync!(inputs);
    expect(yield* fs.exists(join(machineData, "connection.json"))).toBe(true);
    const failure = yield* Effect.flip(definition.up!({ ...inputs, host, machine: fakeMachine() }));
    expect(failure.message).toContain("cargo-xwin isn't installed for this office yet");
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake));
}))));

test("page aliases use Cargo names while the UI gets package names; a rebuild keeps the lock and removes stale sources", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const data = yield* fs.makeTempDirectoryScoped();
  const source = join(import.meta.dir, "../app");
  const pages = ["workflows", "notes"].map(owner => ({ owner, folder: join(data, owner), value: { directory: "desktop" } }));

  for (const { owner, folder } of pages) {
    yield* fs.makeDirectory(join(folder, "desktop/src"), { recursive: true });
    yield* fs.writeFileString(join(folder, "desktop/Cargo.toml"), `[package]\nname = "office-${owner}"\nversion = "0.1.0"\n[dependencies]\noffice-ui.workspace = true\n`);
    yield* fs.writeFileString(join(folder, "desktop/src/lib.rs"), owner);
  }
  const app = yield* workspace(source, data, pages);
  const manifest = Bun.TOML.parse(yield* fs.readFileString(join(app, "Cargo.toml")));
  expect(manifest).toMatchObject({ dependencies: {
    page0: { package: "office-workflows", path: "pages/page0" },
    page1: { package: "office-notes", path: "pages/page1" },
  } });
  const registry = join(app, "src/pages.rs");
  expect(yield* fs.readFileString(registry)).toContain('("workflows", page0::page()), ("notes", page1::page())');
  const lock = join(app, "Cargo.lock");
  yield* fs.writeFileString(lock, "cached");
  const before = yield* fs.stat(registry);
  yield* workspace(source, data, pages);
  expect((yield* fs.stat(registry)).ino).toEqual(before.ino);
  yield* workspace(source, data, pages.slice(1));
  expect(yield* fs.readFileString(join(app, "pages/page0/src/lib.rs"))).toBe("notes");
  expect(yield* fs.exists(join(app, "pages/page1"))).toBe(false);
  expect(yield* fs.readFileString(lock)).toBe("cached");
  expect(yield* fs.readFileString(registry)).not.toContain("workflows");
}))));

test("build, open and uninstall address one Windows install without passing the token to a process or workspace", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const machineData = join(dir, "test's $data");
  const runeSource = join(dir, "checkout");
  const inputs = { office: { dir, name: "sample", launcher: "office" }, machineData, settings: { port: 4000, system_llvm: false, runeSource }, entries: () => [] };
  yield* fs.makeDirectory(join(runeSource, "crates/rune"), { recursive: true });
  yield* fs.writeFileString(join(runeSource, "crates/rune/Cargo.toml"), "");
  yield* fs.makeDirectory(machineData);
  yield* fs.writeFileString(join(machineData, "connection.json"), JSON.stringify({ token: "test-secret" }));
  yield* fs.makeDirectory(join(dir, ".office/packages/desktop"), { recursive: true });
  yield* fs.copy(join(import.meta.dir, "../app"), join(dir, ".office/packages/desktop/app"));
  const machine = join(dir, "machine-bin");
  yield* executables(machine, ["cargo", "rustup", "clang", "llvm-ar", "llvm-rc"]);
  const xwin = yield* applyCargoXwin(dir, "0.24.2");
  const programs: Array<string> = [];

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const tasks: Array<{ action: string; title: string; data: string }> = [];
  const exe = String.raw`C:\Users\Test Name\Office Desktop\office-desktop.exe`;
  const windowsPath = String.raw`\\wsl.localhost\Test\test's $data`;
  const fake = ChildProcessSpawner.make(command => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die("unexpected pipeline");
    }
    expect(command.args.join(" ")).not.toContain("test-secret");
    programs.push(command.command);
    let result = "";
    if (command.command === "wslpath") {
      result = windowsPath;
    } else if (command.command === powershell) {
      const script = String(command.args.at(-1));
      expect(script).not.toContain(windowsPath);
      const encoded = script.match(/FromBase64String\('([^']+)'\)/)?.[1] ?? "";
      tasks.push(JSON.parse(Buffer.from(encoded, "base64").toString()));
      result = exe;
    } else if (command.command === "rustup") {
      expect(command.args).toEqual(["target", "add", target]);
      expect(command.options.env?.PATH).toBe(`${xwin}:${machine}`);
    } else if (command.command === "cargo") {
      expect(command.args.slice(0, 2)).toEqual(["xwin", "rustc"]);
      expect(command.args).toContain("link-arg=/STACK:16777216");
      expect(command.options.env?.PATH).toBe(`${xwin}:${machine}`);
    } else {
      return Effect.die(`unexpected program: ${command.command}`);
    }
    return spawner.spawn(ChildProcess.make("/usr/bin/printf", ["%s\r\n", result], command.options));
  });
  const receipt = join(machineData, "windows-exe.txt");
  yield* Effect.gen(function* () {
    yield* build(inputs, machine);
    expect(programs.slice(0, 2)).toEqual(["rustup", "cargo"]);
    expect(yield* fs.readLink(join(machineData, "rune"))).toBe(runeSource);
    expect(yield* fs.readFileString(receipt)).toBe(`${exe}\n`);
    expect(yield* fs.exists(join(machineData, "app/connection.json"))).toBe(false);
    yield* open(inputs);
    yield* uninstall(inputs);
    expect(yield* fs.exists(receipt)).toBe(false);
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake));
  expect(tasks.map(task => task.action)).toEqual(["install", "open", "uninstall"]);
  expect(new Set(tasks.map(task => task.title)).size).toBe(1);
  expect(tasks[0]?.data).toBe(windowsPath);
}))));
