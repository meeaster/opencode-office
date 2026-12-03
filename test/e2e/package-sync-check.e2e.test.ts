// office check and the readers that finish setup and refresh, in the compiled office: one gathering
// per run, claims from the packages as they are now, and what check still checks while one fails.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git } from "../support/git.ts";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { definitionText, writePackage } from "../support/test-package.ts";

const { root, exe, write, read, commit, fixture } = definitionFixture({ second: false, initialize: false });

/** A package whose setup appends a line to $PROBE each time it runs: `finish` in the reader that finishes refresh. */
const counted = (extra = "") => definitionText(`{setup: () => Effect.sync(() => { appendFileSync(process.env.PROBE, (process.argv.includes("--finish-refresh") ? "finish" : "run") + "\\n"); ${extra}})}`, 'import {appendFileSync} from "node:fs";');

/** An office.yaml reference to a local repository. */
function upstream(name: string) {
  const repo = join(root, name);
  git(["init", "-qb", "main", repo]);
  write(join(repo, "document"), name);
  commit(repo);

  return repo;
}

test("check, standalone up, a named cron run and the reader that finishes refresh each run every setup once", () => {
  const { dir, env, probe, cli, select } = fixture("counted");
  writePackage(join(dir, "packages/counter/office.ts"), counted());
  select("  - name: counter\n");
  cli(0, "sync");
  rmSync(probe, { force: true });
  const lines = () => { try { return read(probe); } catch { return ""; } };

  cli(0, "check");
  expect(lines()).toBe("run\n");
  rmSync(probe);

  // Up gathers before it starts anything (its Compose fails here, after that).
  Bun.spawnSync([exe, "--office", dir, "up"], { cwd: root, env });
  expect(lines()).toBe("run\n");
  rmSync(probe);

  // A named run gathers every package, as any package command does.
  Bun.spawnSync([exe, "--office", dir, "cron", "run", "package.references.update"], { cwd: root, env });
  expect(lines()).toBe("run\n");
  rmSync(probe);

  // Refresh syncs (admission gathers too), then its finishing reader gathers once for up and check.
  Bun.spawnSync([exe, "--office", dir, "refresh"], { cwd: root, env });
  expect(lines().split("\n").filter(line => line === "finish")).toEqual(["finish"]);
}, 60_000);

test("a broken package in check: a failed line naming it, one line for the skipped claim checks, and every other check still runs", () => {
  const { dir, cli, select } = fixture("broken-check");
  const repo = upstream("check-origin");
  const pkg = join(dir, "packages/broken");

  const define = (extra = "") => writePackage(join(pkg, "office.ts"), definitionText(`{setup: c => Effect.gen(function* () {
    yield* tools.require(c,{name:"bun",minimum:"1.4.4",bin:["bun"]});
    ${extra}
    yield* seeds.add(c,{destination:"notes/broken.md",source:"seed/notes/broken.md"});
  })}`, 'import {tools} from "@office/tools"; import {seeds} from "@office/seeds";'), { dependencies: ["tools", "seeds"] });

  define();
  write(join(pkg, "seed/notes/broken.md"), "seed\n");
  select(`  - name: broken\n  - {name: references, settings: {entries: [{name: docs, url: ${repo}}]}}\n`);
  cli(0, "sync");
  cli(0, "check");

  // A requirement added since the last sync shows in check.
  define('yield* tools.require(c,{name:"yq",minimum:"4.44.1",bin:["yq"]});');
  expect(cli(1, "check")).toMatch(/^FAIL package broken: .*requires tool yq, which mise's registry doesn't name/m);

  writePackage(join(pkg, "office.ts"), definitionText('{setup: () => Effect.fail(new PackageError({message: "broken setup"}))}'));
  // The stored seed the receipt names no longer hashes to it: a seed warning would be due if the seeds package's check ran.
  const stored = readdirSync(join(dir, ".office/seeds"), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).filter(path => read(path) === "seed\n");
  expect(stored).toHaveLength(1);
  write(stored[0], "corrupted\n");
  rmSync(join(dir, "references/docs"), { recursive: true });
  const output = cli(1, "check");
  expect(output).toMatch(/^FAIL package broken: .*broken setup/m);
  expect(output.match(/^WARN package claims: not checked while a package doesn't load: .*packages' own check functions/gm)).toHaveLength(1);
  // The references package's check is one of them.
  expect(output).not.toMatch(/broken\.md|\.office\/seeds|references\/docs/);
}, 60_000);

const referenceLines = (text: string) => text.split("\n").filter(line => /reference|GitHub/.test(line));

test("check's GitHub hosts come from access declarations, a reference-adding package's own included; a references record that doesn't read is reported, the other lines stay", () => {
  const { dir, home, cli, select } = fixture("applied-check");
  const repo = upstream("applied-origin");
  // A package's reference on a second GitHub host, which Git fetches from a local repository.
  const contributed = "https://ghe.example.test/org/docs.git";
  const mirror = upstream("contributed-origin");
  write(join(home, ".gitconfig"), `[url "${mirror}"]\n\tinsteadOf = ${contributed}\n`);
  // gh knows both hosts: only the declared reference narrows the hosts check looks at to its own.
  write(join(home, ".config/gh/hosts.yml"), "github.com: {}\nghe.example.test: {}\n");
  writePackage(join(dir, "packages/contrib/office.ts"), definitionText(`{setup: c => references.add(c, {name:"contrib-docs",url:"${contributed}"})}`, 'import { references } from "@office/references";'), { dependencies: ["references"] });
  write(join(dir, "packages/contrib/access.ts"), `import { Package } from "@office/sdk";\nexport default Package.access(() => [{ name: "contrib-docs", url: "${contributed}", access: "read" }]);\n`);
  write(join(dir, "packages/contrib/package.json"), JSON.stringify({ name: "@office/contrib", office: { definition: "./office.ts", access: "./access.ts", dependencies: ["@office/references"] } }));
  select(`  - name: contrib\n  - {name: references, settings: {entries: [{name: docs, url: ${repo}}]}}\n`);
  write(join(home, "bin/gh"), `#!/bin/sh
case "$1" in
  --version) echo "gh version 2.104.0 (fixture)";;
  auth) echo '{"hosts":{"github.com":[{"state":"success","active":true,"login":"fixture","tokenSource":"keyring"}]}}';;
  *) exit 1;;
esac
`, 0o755);
  write(join(dir, "office.yaml"), `${read(join(dir, "office.yaml"))}git: {credentials: gh}\n`);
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
test("the office and references plugins' bundles load in a fresh process: the guidance office instructions prints, and the references with their owners", () => {
  const { dir, env, cli } = fixture("bundle");
  write(join(dir, "office.yaml"), "name: bundle\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: aws-emulator\n");
  cli(0, "sync", "--packages");
  expect(read(join(dir, ".opencode/plugins/office/index.js"))).not.toContain("@office/sdk");

  /** The entry `key` the bundle of the plugin `name` puts on a session, run in a fresh process. */
  const entry = (name: string, key: string) => {
    // OpenCode supplies effect and @opencode/plugin to a plugin by name; so does this process. The
    // text goes to a file: the plugin's log lines go to standard output here.
    const out = join(root, `bundle-${name}.txt`);
    const script = `
      (await import(${JSON.stringify(Bun.resolveSync("@opencode/plugin/runtime", import.meta.dir))})).ensurePluginRuntime();
      const { Effect, Exit, Scope } = await import(${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))});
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
