import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { standardProgram, typedProject } from "../support/typed-project.ts";
import { declaration } from "./package-command.fixture.ts";

setDefaultTimeout(30_000);

test("a package named sdk can use the installed core SDK, but a stand-in definition cannot be selected", async () => {
  using f = await typedProject();
  f.write("office.ts", standardProgram('import Sdk from "@fixture/local";', "yield* Sdk();"));
  f.write("packages/local/index.ts", declaration("sdk", `{
    commands: { "sdk show": { summary: "Show SDK", result: () => Effect.succeed("real SDK") } },
  }`));
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "sdk", "show")).toBe("real SDK\n");
  expect(f.cli(0, "--help")).toMatch(/sdk show\s+Show SDK/);
  const applied = f.read(".office/packages/sdk/index.ts");

  f.write("packages/local/index.ts", `
    import { Package } from "@office/core/sdk";
    const standIn = { define: definition => definition };
    export default Package.declare(import.meta.url, { id: "sdk", description: "Stand-in" }, standIn.define({}));
  `);
  expect(f.cli(1, "sync", "--packages")).toContain("Package.declare requires a Package.define from the same SDK");
  expect(f.read(".office/packages/sdk/index.ts")).toBe(applied);
});

test("invalid settings stop selection before setup or publication, including for help and commands", async () => {
  using f = await typedProject();
  const marker = join(f.dir, "first-setup");
  f.write("packages/local/first/index.ts", declaration("first", `{
    setup: () => Effect.sync(() => writeFileSync(${JSON.stringify(marker)}, "setup")),
    commands: { "first show": { summary: "Show first", result: () => Effect.succeed("first shown") } },
  }`, 'import { writeFileSync } from "node:fs";'));
  const second = "packages/local/second/index.ts";
  f.write(second, declaration("second", "{ settings: Schema.Struct({ port: Schema.Number }) }"));
  const select = (port: number | string) => f.write("office.ts", standardProgram(`
    import First from "./packages/local/first/index.ts";
    import Second from "./packages/local/second/index.ts";
  `, `yield* First(); yield* Second({ port: ${JSON.stringify(port)} });`));

  select(4600);
  f.cli(0, "sync", "--packages");
  expect(f.read("first-setup")).toBe("setup");
  rmSync(marker);
  const applied = f.read(".office/runtime/settings.json");
  select("4600");
  for (const args of [["first", "show"], ["sync", "--packages"], ["--help"]]) {
    const problem = f.cli(1, ...args);
    expect(problem).toContain("second");
    expect(problem).toContain("port");
    expect(problem).toContain("Expected number");
  }
  expect(f.read(".office/runtime/settings.json")).toBe(applied);
  expect(existsSync(marker)).toBe(false);

  f.write(second, declaration("second", "{ settings: Schema.String }"));
  select(4600);
  expect(f.cli(1, "sync", "--packages")).toContain("second");
  expect(f.read(".office/runtime/settings.json")).toBe(applied);
  expect(existsSync(marker)).toBe(false);
});

test("a registry entry identifies its contributor, live source and separate published root", async () => {
  using f = await typedProject();
  f.write("packages/local/provider/items.ts", `
    import { Registry } from "@office/core/sdk";
    import { Schema } from "effect";
    export const items = Registry.define({ id: "provider.items", schema: Schema.Struct({ name: Schema.String, path: Schema.String }) });
  `);
  f.write("packages/local/provider/index.ts", declaration("provider", `{
    setup: ctx => ctx.registry(items),
    commands: { "provider show": { summary: "Show", result: ({ entries }) => Effect.sync(() => {
      const [item] = entries(items);
      return [item.owner, item.folder, item.root, readFileSync(join(item.folder, item.value.path), "utf8")].join("|");
    }) } },
  }`, 'import { readFileSync } from "node:fs"; import { join } from "node:path"; import { items } from "./items.ts";'));
  f.write("packages/local/consumer/index.ts", declaration("consumer", `{
    setup: ctx => items.add(ctx, { name: "doc", path: "data/doc.txt" }),
  }`, 'import { items } from "../provider/items.ts";', ["provider"]));
  f.write("office.ts", standardProgram(`
    import Provider from "./packages/local/provider/index.ts";
    import Consumer from "./packages/local/consumer/index.ts";
  `, "yield* Consumer(); yield* Provider();"));
  f.write("packages/local/consumer/data/doc.txt", "published");
  f.cli(0, "sync", "--packages");
  f.write("packages/local/consumer/data/doc.txt", "edited");
  expect(f.cli(0, "provider", "show").trim().split("|")).toEqual([
    "consumer", join(f.dir, "packages/local/consumer"), join(f.dir, ".office/packages/consumer"), "edited",
  ]);
  expect(f.read(".office/packages/consumer/data/doc.txt")).toBe("published");
});

test("the project's Effect peer provides filesystem, processes, settings and command results", async () => {
  using f = await typedProject();
  f.write("packages/local/index.ts", declaration("notes", `{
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
  }`, 'import { FileSystem } from "effect"; import { ChildProcess, ChildProcessSpawner } from "effect/process";'));
  f.write("office.ts", standardProgram('import Notes from "@fixture/local";', 'yield* Notes({ label: "edited" });'));
  expect(f.cli(0, "sync", "--packages")).toContain("package notes: wrote notes.local");
  expect(f.read("notes.local")).toBe("spawned\n");
  expect(f.read(".git/info/exclude").split("\n")).toContain("/notes.local");
  expect(f.invoke("notes", "show")).toMatchObject({ status: 0, stdout: "label edited\n" });
  const failed = f.invoke("notes", "fail");
  expect(failed).toMatchObject({ status: 1, stdout: "" });
  expect(failed.stderr).toContain("no notes yet");
});
