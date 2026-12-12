import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { packageProject, read, write } from "../support/package-project.ts";
import { commitProject } from "../support/typed-project.ts";

function upstream(root: string, name: string) {
  const repo = join(root, name);
  git(["init", "-qb", "main", repo]);
  write(join(repo, "document"), name);
  commitProject(repo);
  return repo;
}

test("check, applied up, a named cron run and refresh each gather setup once", async () => {
  using o = await packageProject();
  const probe = o.path("probe");
  o.declare("counter", `{setup: () => Effect.sync(() => appendFileSync(${JSON.stringify(probe)}, "run\\n"))}`);
  o.select(["counter"]);
  o.write("office.ts", `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(probe)}, "owner\\n");\n` + o.read("office.ts"));
  o.cli(0, "sync");
  expect(read(probe)).toBe("owner\nrun\n");
  for (const args of [["check"], ["up"], ["cron", "run", "package.references.update"], ["refresh"]]) {
    rmSync(probe);
    const result = o.invoke(...args);
    expect(result.status, result.stderr).toBe(args[0] === "check" ? 0 : 1);
    expect(read(probe), args.join(" ")).toBe(args[0] === "up" ? "run\n" : "owner\nrun\n");
  }
}, 60_000);

test("check diagnoses current tool demands and stops before probing claims of an invalid selection", async () => {
  using o = await packageProject();
  const { dir, cli } = o;
  const repo = upstream(o.root, "check-origin");
  const define = (extra = "") => o.declare("broken", `{setup: c => Effect.gen(function* () {
    yield* tools.require(c,{name:"bun",minimum:"1.4.4",bin:["bun"]});
    ${extra}
    yield* seeds.add(c,{destination:"notes/broken.md",source:"seed/notes/broken.md"});
  })}`, 'import {tools} from "@office/core/tools/handles"; import {seeds} from "@office/core/seeds/handles";', ["tools", "seeds"]);

  define();
  o.write("packages/local/broken/seed/notes/broken.md", "seed\n");
  o.select(["broken"], { references: { entries: [{ name: "docs", url: repo }] } });
  cli(0, "sync");
  cli(0, "check");

  define('yield* tools.require(c,{name:"yq",minimum:"4.44.1",bin:["yq"]});');
  expect(cli(1, "check")).toContain("requires tool yq, which mise's registry doesn't name");
  o.declare("broken", '{setup: () => Effect.fail(new PackageError({message: "broken setup"}))}');
  // The stored seed the receipt names no longer hashes to it: a seed warning would be due if the seeds package's check ran.
  const stored = readdirSync(join(dir, ".office/seeds"), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(path => read(path) === "seed\n");
  expect(stored).toHaveLength(1);
  write(stored[0], "corrupted\n");
  rmSync(join(dir, "references/docs"), { recursive: true });
  const output = cli(1, "check");
  expect(output).toContain("broken setup");
  expect(output).toContain("package broken");
  // The references package's check is one of them.
  expect(output).not.toMatch(/broken\.md|\.office\/seeds|references\/docs/);
}, 60_000);

const referenceLines = (text: string) => text.split("\n").filter(line => /reference|GitHub/.test(line));

test("check's GitHub hosts come from access declarations, a reference-adding package's own included; a references record that doesn't read is reported, the other lines stay", async () => {
  using o = await packageProject();
  const { root, dir, home, cli, select } = o;
  const repo = upstream(root, "applied-origin");
  // A package's reference on a second GitHub host, which Git fetches from a local repository.
  const contributed = "https://ghe.example.test/org/docs.git";
  const mirror = upstream(root, "contributed-origin");
  write(join(home, ".gitconfig"), `[url "${mirror}"]\n\tinsteadOf = ${contributed}\n`);
  // gh knows both hosts: only the declared reference narrows the hosts check looks at to its own.
  write(join(o.env.XDG_CONFIG_HOME, "gh/hosts.yml"), "github.com: {}\nghe.example.test: {}\n");
  o.declare("contrib", `{setup: c => references.add(c, {name:"contrib-docs",url:"${contributed}"})}`, 'import { references } from "@office/core/references/handles";', ["references"], { access: "./access.ts" });
  o.write("packages/local/contrib/access.ts", `import { Package } from "@office/core/sdk";\nexport default Package.access(() => [{ name: "contrib-docs", url: "${contributed}", access: "read" }]);\n`);
  select(["contrib"], { references: { entries: [{ name: "docs", url: repo }] } });
  o.shim("gh", `
case "$1" in
  --version) echo "gh version 2.104.0 (fixture)";;
  auth) echo '{"hosts":{"github.com":[{"state":"success","active":true,"login":"fixture","tokenSource":"keyring"}]}}';;
  *) exit 1;;
esac
`);
  o.write("office.ts", o.read("office.ts").replace('{ name: "studio" }', '{ name: "studio", git: { credentials: "gh" } }'));
  cli(0, "sync");
  expect(git(["rev-parse", "HEAD"], join(dir, "references/contrib-docs"))).toBe(git(["rev-parse", "HEAD"], mirror));
  // The contributed checkout moved to another origin.
  git(["remote", "set-url", "origin", repo], join(dir, "references/contrib-docs"));
  const before = referenceLines(cli(1, "check"));
  expect(before).toContainEqual(expect.stringContaining(`FAIL package references: reference contrib-docs: references/contrib-docs/ has origin ${repo}, not the declared ${contributed}`));
  expect(before).toContainEqual(expect.stringMatching(/^(?:ok {2}|FAIL) GitHub ghe\.example\.test: /));
  expect(before).not.toContainEqual(expect.stringMatching(/GitHub github\.com: /));

  write(join(dir, ".office/data/references/resolved.json"), "{");
  const after = referenceLines(cli(1, "check"));
  expect(after).toContainEqual(expect.stringMatching(/^FAIL package references: \.office\/data\/references\/resolved\.json: /));
  expect(after.filter(line => !line.includes("resolved.json"))).toEqual(before);
}, 60_000);

// The office and references plugins' bundles carry their own code: a process that registers only
// what OpenCode supplies, outside the office, loads each.
test("the office and references plugins' bundles load in a fresh process: the guidance office instructions prints, and the references with their owners", async () => {
  using o = await packageProject();
  const { dir, root, env, cli } = o;
  o.select([], {}, 'import { AwsEmulator } from "@office/core/aws-emulator";', "yield* AwsEmulator();");
  o.write("office.lock", o.read("office.lock").replace("tools:\n", "tools:\n  aqua:aws/aws-cli: { version: 2.40.4 }\n"));
  cli(0, "sync", "--packages");
  expect(read(join(dir, ".opencode/plugins/office/index.js"))).not.toMatch(/from ["']@office\/(?:core\/)?sdk/);

  /** The entry `key` the bundle of the plugin `name` puts on a session, run in a fresh process. */
  const entry = (name: string, key: string) => {
    // OpenCode supplies effect and @opencode/plugin to a plugin by name; so does this process. The
    // text goes to a file: the plugin's log lines go to standard output here.
    const out = join(root, `bundle-${name}.txt`);
    const script = `
      (await import(${JSON.stringify(Bun.resolveSync("@opencode/plugin/runtime", import.meta.dir))})).ensurePluginRuntime();
      const { Effect, Exit, Scope } = await import("effect");
      const plugin = (await import(${JSON.stringify(join(dir, `.opencode/plugins/${name}/index.js`))})).default;
      const hooks = [];
      let text = "";
      const registered = { dispose: Effect.void };
      const scope = Effect.runSync(Scope.make());
      await Effect.runPromise(plugin.effect({
        location: { directory: ${JSON.stringify(dir)} },
        session: { hook: (_, handler) => Effect.sync(() => (hooks.push(handler), registered)), instructions: { entry: { put: entry => Effect.sync(() => { if (entry.key === ${JSON.stringify(key)}) text = entry.value; }) } }, compact: () => Effect.succeed({}) },
        skill: { transform: () => Effect.succeed(registered), list: () => Effect.succeed({ data: [] }), reload: () => Effect.void },
        mcp: { transform: () => Effect.succeed(registered) },
        tool: { transform: () => Effect.succeed(registered) },
      }).pipe(Scope.provide(scope)));
      for (const hook of hooks) await Effect.runPromise(hook({ sessionID: "fixture" }));
      await Effect.runPromise(Scope.close(scope, Exit.void));
      (await import("node:fs")).writeFileSync(${JSON.stringify(out)}, text);
    `;

    const fresh = Bun.spawnSync([process.execPath, "--no-install", "-e", script], { cwd: root, env: { ...env, PATH: `${env.PATH}:${join(process.execPath, "..")}` } });
    expect(fresh.exitCode, fresh.stderr.toString()).toBe(0);

    return read(out);
  };

  const guidance = entry("office", "office");
  expect(guidance).toBe(cli(0, "instructions", dir).trimEnd());
  expect(guidance).not.toContain("references/floci/");
  expect(entry("references", "references")).toMatch(/`references\/floci\/`: .*\(package aws-emulator\)/);
  expect(JSON.parse(readFileSync(join(dir, ".office/data/references/resolved.json"), "utf8")).references).toContainEqual(expect.objectContaining({ name: "floci", owner: "aws-emulator", ref: "main" }));
}, 60_000);
