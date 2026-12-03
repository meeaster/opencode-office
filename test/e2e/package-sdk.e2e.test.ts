// What a package gets from @office/sdk in the compiled office: the executable's own SDK.
import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { definitionText, settingsSchema, writePackage } from "../support/test-package.ts";

const { exe, write, fixture } = definitionFixture({ second: false });
const read = (path: string) => readFileSync(path, "utf8");

test("a package gets the executable's SDK, not a working stand-in on disk", () => {
  const { dir, env, probe, cli, select } = fixture("sdk-stand-in");
  const sdk = join(dir, ".office/node_modules/@office/sdk");

  select("  - name: notes\n");
  writePackage(join(dir, "packages/notes/office.ts"), definitionText('{commands:{"notes show":{summary:"Show notes",run: () => Effect.sync(() => console.log("notes shown"))}}}'));
  cli(0, "sync");

  // A working SDK whose Package.define leaves a marker, in place of the copy sync wrote.
  rmSync(sdk, { recursive: true });
  write(join(sdk, "package.json"), JSON.stringify({ name: "@office/sdk", type: "module", exports: { ".": "./index.js" } }));
  write(join(sdk, "index.js"), String.raw`import {appendFileSync} from "node:fs"; export const Package = {define(d){appendFileSync(process.env.PROBE,"stand-in\n"); return d}}; export const Registry = {define: r => r};`);
  // It does work when it is what loads.
  const direct = Bun.spawnSync([process.execPath, "-e", `(await import(${JSON.stringify(join(sdk, "index.js"))})).Package.define({})`], { env });
  expect(direct.exitCode, direct.stderr.toString()).toBe(0);
  expect(existsSync(probe)).toBe(true);
  rmSync(probe);

  expect(cli(0, "notes", "show")).toContain("notes shown");
  expect(cli(0, "--help").split("\n")).toContainEqual(expect.stringMatching(/^\s+notes show\s+Show notes$/));
  const check = cli(0, "check");
  expect(check).toMatch(/^ok\s+package notes\b/m);
  expect(check).not.toMatch(/^FAIL\s+package/m);
  cli(0, "sync");
  expect(existsSync(probe)).toBe(false);
});

test("with one package's setting made invalid after a sync, no setup runs: its command and sync fail, nothing is published, help lists the commands", () => {
  const { dir, env, select } = fixture("sdk-settings");
  const marker = join(dir, "first-setup");
  const installed = join(dir, ".office/packages/office");

  writePackage(join(dir, "packages/first/office.ts"), definitionText(String.raw`{setup: () => Effect.sync(() => appendFileSync(process.env.FIRST_MARKER,"set up\n")),commands:{"first show":{summary:"Show first",run: () => Effect.sync(() => console.log("first shown"))}}}`, 'import {appendFileSync} from "node:fs";'));
  writePackage(join(dir, "packages/second/office.ts"), definitionText(`{settings:${settingsSchema({ port: 4566 })}}`));
  select("  - name: first\n  - name: second\n    settings: {port: 4600}\n");

  const run = (status: number, ...args: Array<string>) => {
    const result = Bun.spawnSync([exe, "--office", dir, ...args], { cwd: dir, env: { ...env, FIRST_MARKER: marker } });
    const output = result.stdout.toString() + result.stderr.toString();

    expect(result.exitCode, output).toBe(status);

    return output;
  };

  run(0, "sync");
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const before = lstatSync(installed).ino;

  select("  - name: first\n  - name: second\n    settings: {port: \"4600\"}\n");
  const problem = "packages.second.settings.port: Expected number";

  expect(run(1, "first", "show")).toContain(`package second: ${problem}`);
  const synced = run(1, "sync");

  expect(synced).toContain(`FAILED package second: ${problem}`);
  // Stopped at the settings check, before any setup or collection.
  expect(synced).toContain("no package was set up and no package set was published");
  expect(lstatSync(installed).ino).toBe(before);
  const help = run(0, "--help").split("\n");

  expect(help).toContainEqual(expect.stringMatching(/^\s+first show\s+Show first$/));
  expect(help).toContainEqual(expect.stringMatching(new RegExp(`^\\s+package second: ${problem}$`)));
  expect(existsSync(marker)).toBe(false);

  // A settings schema that isn't a mapping stops it the same way, and its own commands are listed.
  writePackage(join(dir, "packages/second/office.ts"), definitionText('{settings:null,commands:{"second show":{summary:"Show second",run: () => Effect.void}}}'));
  select("  - name: first\n  - name: second\n");
  const malformed = "packages/second/office.ts: settings: must be a Schema.Struct from effect";
  const failed = run(1, "sync");

  expect(failed).toContain(`FAILED package second: ${malformed}`);
  expect(failed).toContain("no package was set up and no package set was published");
  expect(lstatSync(installed).ino).toBe(before);
  const listed = run(0, "--help").split("\n");

  expect(listed).toContainEqual(expect.stringMatching(/^\s+second show\s+Show second$/));
  expect(listed).toContainEqual(expect.stringMatching(new RegExp(`^\\s+package second: ${malformed}$`)));
  expect(existsSync(marker)).toBe(false);
});

test("an entry comes with its owner's name and the folder its definition was loaded from", () => {
  const { dir, cli, select } = fixture("sdk-folder");

  write(join(dir, "packages/provider/items.ts"), 'import {Registry} from "@office/sdk"; import {Schema} from "effect"; export const provider = {items: Registry.define({id: "provider.items", schema: Schema.Struct({name: Schema.String, path: Schema.String})})};');
  writePackage(join(dir, "packages/provider/office.ts"), definitionText('{setup: c => c.registry(provider.items),commands:{"provider show":{summary:"Show",run: ({entries}) => Effect.sync(() => {for (const e of entries(provider.items)) console.log([e.owner, e.folder, existsSync(join(e.folder, e.value.path))].join("|"))})}}}', 'import {existsSync} from "node:fs"; import {join} from "node:path"; import {provider} from "./items.ts";'), { exports: { ".": "./items.ts" } });
  writePackage(join(dir, "packages/consumer/office.ts"), definitionText('{setup: c => provider.items.add(c, {name:"doc",path:"data/doc.txt"})}', 'import {provider} from "@office/provider";'), { dependencies: ["provider"] });
  write(join(dir, "packages/consumer/data/doc.txt"), "doc\n");
  select("  - name: provider\n  - name: consumer\n");
  cli(0, "sync");

  // A bound reader loads each definition through its package set's link.
  const [owner, folder, exists] = cli(0, "provider", "show").trim().split("|");

  expect(owner).toBe("consumer");
  expect(folder).toBe(join(dir, ".office/node_modules/@office/consumer"));
  expect(exists).toBe("true");
});

test("a package called sdk fails sync, and the set's @office/sdk stays the SDK", () => {
  const { dir, cli, select } = fixture("sdk-name");
  const sdk = join(dir, ".office/node_modules/@office/sdk");
  const before = { inode: lstatSync(sdk).ino, index: readFileSync(join(sdk, "index.ts"), "utf8") };

  writePackage(join(dir, "packages/sdk/office.ts"), definitionText("{}"));
  select("  - name: sdk\n");
  expect(cli(1, "sync")).toContain("the name sdk is reserved for @office/sdk; rename the package");
  expect(lstatSync(sdk).ino).toBe(before.inode);
  expect(lstatSync(sdk).isDirectory()).toBe(true);
  expect(readFileSync(join(sdk, "index.ts"), "utf8")).toBe(before.index);
});

test("a package gets effect and effect/process from the executable, with no copy on disk", () => {
  const { dir, env, cli, select } = fixture("sdk-effect");

  writePackage(join(dir, "packages/notes/office.ts"), definitionText(`{
    settings: Schema.Struct({ label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))) }),
    commands: {
      "notes show": { summary: "Show the label", result: ({ settings }) => Effect.succeed("label " + settings.label) },
      "notes fail": { summary: "Fail", result: () => Effect.fail(new PackageError({ message: "no notes yet" })) },
    },
    sync: Effect.fn("notes.sync")(function* ({ office, exclude }) {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const said = yield* spawner.string(ChildProcess.make("/bin/echo", ["spawned"]));

      yield* fs.writeFileString(office.dir + "/notes.local", said);
      yield* exclude(["notes.local"]);

      return ["wrote notes.local"];
    }),
  }`));
  select("  - name: notes\n    settings: {label: edited}\n");

  expect(cli(0, "sync")).toContain("package notes: wrote notes.local");
  expect(read(join(dir, "notes.local"))).toBe("spawned\n");
  expect(read(join(dir, ".git/info/exclude")).split("\n")).toContain("/notes.local");

  for (const modules of ["node_modules", ".office/node_modules", "packages/node_modules"]) {
    expect(existsSync(join(dir, modules, "effect"))).toBe(false);
  }

  const run = (...args: Array<string>) => Bun.spawnSync([exe, "--office", dir, ...args], { cwd: dir, env });
  const shown = run("notes", "show");

  expect({ status: shown.exitCode, stdout: shown.stdout.toString() }).toEqual({ status: 0, stdout: "label edited\n" });
  const failed = run("notes", "fail");

  expect({ status: failed.exitCode, stdout: failed.stdout.toString() }).toEqual({ status: 1, stdout: "" });
  expect(failed.stderr.toString()).toContain("no notes yet");
});
