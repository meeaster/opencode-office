import { expect, test } from "bun:test";
import { lstatSync, readlinkSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { packageProject, read } from "../support/package-project.ts";

type Project = Awaited<ReturnType<typeof packageProject>>;
const imports = `
  import { opencode } from "@office/core/opencode/handles";
  import { references } from "@office/core/references/handles";
  import { tools } from "@office/core/tools/handles";
  import { mise } from "@office/core/mise-integration/handles";
`;

function claims(o: Project, edited = false) {
  o.declare("first", `{
    setup: c => Effect.gen(function* () {
      yield* tools.require(c, {name:"bun",minimum:"1.4.4",bin:["bun"]});
      yield* mise.tasks.add(c, {name:"hello",script:"hello.sh",description:"Say ${edited ? "goodbye" : "hello"}"});
      yield* references.add(c, {name:"first-${edited ? "guide" : "docs"}",url:"https://example.invalid/docs.git"});
      ${edited ? "" : 'yield* opencode.plugins.add(c, {directory: "plugin"});'}
    }),
    sync: ({office}) => Effect.sync(() => writeFileSync(join(office.dir, "first.md"), "${edited ? "edited" : "first"}")),
  }`, imports, ["opencode", "references", "tools", "mise-integration"]);
  o.write("packages/local/first/hello.sh", "echo hello\n");
  o.write("packages/local/first/plugin/index.ts", 'export default { id: "first", async setup() {} };');
}

function plugin(o: Project, id: string, directory = "plugin") {
  o.declare(id, `{setup: c => opencode.plugins.add(c, {directory:"${directory}"})}`, imports, ["opencode"]);
  o.write(`packages/local/${id}/plugin/index.ts`, `export default { id: "${id}", async setup() {} };`);
}

const fragment = ".office/mise/first.toml";
const applied = ".office/data/references/resolved.json";

function snapshot(o: Project) {
  const machine = join(o.env.OFFICE_MISE_CONFIG_DIR, "conf.d");
  return {
    links: readdirSync(machine).sort().map(file => [file, readlinkSync(join(machine, file))]),
    record: read(o.env.OFFICE_MACHINE_RECORD),
    files: [fragment, applied, "office.lock", "first.md", ".office/runtime/settings.json", ".office/opencode/copies.json",
      ".opencode/plugins/first/index.js", ".opencode/plugins/third/index.js",
      ".office/packages/first/index.ts", ".office/packages/third/index.ts"].map(path => [o.read(path), lstatSync(o.path(path)).ino]),
  };
}

test("failed setup keeps tasks, tools, plugins, hooks, references and withdrawals together until repair", async () => {
  using o = await packageProject();
  claims(o);
  o.declare("second", "{}");
  plugin(o, "third");
  o.select(["first", "second", "third"]);
  o.sync();
  const before = snapshot(o);
  expect(o.read(fragment)).toContain("Say hello");
  expect(o.read(applied)).toContain("first-docs");

  o.declare("second", '{setup: () => Effect.fail(new PackageError({message:"second is broken"}))}');
  claims(o, true);
  rmSync(o.path("packages/local/first/plugin"), { recursive: true });
  o.select(["first", "second"]);
  expect(o.sync(1)).toContain("second is broken");
  expect(snapshot(o)).toEqual(before);

  o.declare("second", "{}");
  o.sync();
  expect(o.read(".office/packages/first/index.ts")).toContain("Say goodbye");
  expect(o.read(fragment)).toContain("Say goodbye");
  expect(o.read(applied)).toContain("first-guide");
  expect(o.read(applied)).not.toContain("first-docs");
  expect(o.read("first.md")).toBe("edited");
  for (const name of ["first", "third"]) {
    expect(lstatSync(o.path(`.opencode/plugins/${name}`), { throwIfNoEntry: false })).toBeUndefined();
  }
  expect(o.has(".office/packages/third")).toBe(false);
  o.declare("first", '{setup: c => references.add(c,{name:"first-guide",url:"https://example.invalid/docs.git"})}', imports, ["references"]);
  o.sync();
  expect(o.has(fragment)).toBe(false);
}, 60_000);

test("missing declarations or registry providers cannot partially withdraw or deliver another package", async () => {
  using o = await packageProject();
  claims(o);
  plugin(o, "third");
  o.declare("provider", '{setup: c => c.registry(Registry.define({id:"provider.items",schema:Schema.Struct({name:Schema.String})}))}');
  o.select(["provider", "first", "third"]);
  o.sync();
  const before = snapshot(o);
  o.write("office.ts", o.read("office.ts").replace("yield* Local2();", "Local2();"));
  expect(o.sync(1)).toContain("Unyielded selection: third");
  expect(snapshot(o)).toEqual(before);

  claims(o, true);
  plugin(o, "incoming");
  o.select(["provider", "first", "incoming"]);
  rmSync(o.path("packages/local/provider/index.ts"));
  expect(o.sync(1)).toContain("provider");
  expect(snapshot(o)).toEqual(before);
  expect(o.has(".opencode/plugins/incoming")).toBe(false);

  o.declare("incoming", '{setup: c => items.add(c,{name:"entry"})}', 'const items = Registry.define({id:"provider.items",schema:Schema.Struct({name:Schema.String})});');
  o.select(["first", "incoming"]);
  expect(o.sync(1)).toContain("no provider registered provider.items");
  expect(snapshot(o)).toEqual(before);
  expect(o.has(".office/packages/provider")).toBe(true);
}, 60_000);

test("an invalid OpenCode asset blocks replacement and withdrawal, and unknown delivery files survive", async () => {
  using o = await packageProject();
  plugin(o, "moving");
  o.declare("leaving", "{}");
  o.select(["leaving", "moving"]);
  o.sync();
  const pluginFile = ".opencode/plugins/moving/index.js";
  const bytes = o.read(pluginFile);
  const original = o.read(".office/packages/moving/index.ts");
  plugin(o, "moving", "missing");
  o.select(["moving"]);
  expect(o.sync(1)).toContain("existing directory inside the package");
  expect(o.read(".office/packages/moving/index.ts")).toBe(original);
  expect(o.read(pluginFile)).toBe(bytes);
  expect(o.has(".office/packages/leaving")).toBe(true);

  plugin(o, "moving");
  o.write(".office/packages/leaving/unknown", "owner");
  expect(o.sync(1)).toContain("unowned or changed");
  expect(o.read(".office/packages/leaving/unknown")).toBe("owner");
  expect(o.read(pluginFile)).toBe(bytes);
}, 60_000);
