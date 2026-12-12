import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { run } from "../../../test/support/effect.ts";
import { build, open, uninstall } from "../build.ts";
import { workspace } from "../build-workspace.ts";
import { powershell } from "../build-windows.ts";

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
  const inputs = { office: { dir, name: "sample", launcher: "office" }, machineData, settings: { port: 4000, runeSource }, entries: () => [] };
  yield* fs.makeDirectory(join(runeSource, "crates/rune"), { recursive: true });
  yield* fs.writeFileString(join(runeSource, "crates/rune/Cargo.toml"), "");
  yield* fs.makeDirectory(machineData);
  yield* fs.writeFileString(join(machineData, "connection.json"), JSON.stringify({ token: "test-secret" }));
  yield* fs.makeDirectory(join(dir, ".office/packages/desktop"), { recursive: true });
  yield* fs.copy(join(import.meta.dir, "../app"), join(dir, ".office/packages/desktop/app"));

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const tasks: Array<{ action: string; title: string; data: string }> = [];
  const exe = String.raw`C:\Users\Test Name\Office Desktop\office-desktop.exe`;
  const windowsPath = String.raw`\\wsl.localhost\Test\test's $data`;
  const fake = ChildProcessSpawner.make(command => {
    if (!ChildProcess.isStandardCommand(command)) {
      return Effect.die("unexpected pipeline");
    }
    expect(command.args.join(" ")).not.toContain("test-secret");
    let result = "";
    if (command.command === "wslpath") {
      result = windowsPath;
    } else if (command.command === powershell) {
      const script = String(command.args.at(-1));
      expect(script).not.toContain(windowsPath);
      const encoded = script.match(/FromBase64String\('([^']+)'\)/)?.[1] ?? "";
      tasks.push(JSON.parse(Buffer.from(encoded, "base64").toString()));
      result = exe;
    } else if (command.command === "cargo") {
      expect(command.args.slice(0, 2)).toEqual(["xwin", "rustc"]);
      expect(command.args).toContain("link-arg=/STACK:16777216");
    } else {
      return Effect.die(`unexpected program: ${command.command}`);
    }
    return spawner.spawn(ChildProcess.make("/usr/bin/printf", ["%s\r\n", result], command.options));
  });
  const receipt = join(machineData, "windows-exe.txt");
  yield* Effect.gen(function* () {
    yield* build(inputs);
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
