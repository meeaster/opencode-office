// The compiled-office fixture the package-definition end-to-end files share. Each file calls
// definitionFixture() once, at the top level: it registers that file's own beforeAll/afterAll, so
// files run in parallel each get their own executables and scratch folder.
import { afterAll, beforeAll, expect, setDefaultTimeout } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import { Effect, Result, Schema } from "effect";
import { fixtureExecutable } from "./compiled.fixture.ts";
import { hookHandler, importPlugin, promptEvent, startPlugin } from "./plugin-office.fixture.ts";
import type { Host as ExecutorHost } from "../../packages/executor/plugin/index.ts";
import type { Host as OfficeHost } from "../../packages/office/plugin/index.ts";
import type { Host as ReferencesHost } from "../../packages/references/plugin/index.ts";
import type { Host as ReposHost } from "../../packages/repos/plugin/index.ts";
import { git } from "./git.ts";
import { definitionText, pinnedMise, sharedToolsLock, writePackage } from "./test-package.ts";
import { parseResolved } from "../../packages/references/resolved.ts";
import { toolPath } from "../../src/tool.ts";

const MachineFiles = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String })) }));

/** mise's newest release at least three days old on the fixture's GitHub. */
export const miseRelease = "2026.11.11";

/** GitHub's answer for mise's releases, trimmed to the fields office reads. */
const miseReleases = [{
  tag_name: `v${miseRelease}`, target_commitish: "main", prerelease: false, draft: false, published_at: "2026-11-12T00:00:00Z",
  assets: [{ name: `mise-v${miseRelease}-linux-x64`, state: "uploaded", digest: `sha256:${"0".repeat(64)}`, browser_download_url: `https://github.com/jdx/mise/releases/download/v${miseRelease}/mise-v${miseRelease}-linux-x64` }],
}];

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

const read = (path: string) => readFileSync(path, "utf8");

function commit(repo: string) {
  git(["add", "-A"], repo);
  git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "fixture"], repo);

  return git(["rev-parse", "HEAD"], repo);
}

/** Set `second: false` when the file needs no variant binary; `initialize: false` starts each office with only its declarations, for tests that perform their own first sync. */
export function definitionFixture({ second = true, initialize = true } = {}) {
  // Each test spawns the compiled office many times; under a parallel run it gets 30s, not Bun's 5s.
  setDefaultTimeout(30_000);

  const root = mkdtempSync(join(tmpdir(), "office-definition-"));
  // The office's GitHub API: setup's lookup of mise's releases; any other request is a 404.
  const github = new Worker(new URL("./github-api.worker.ts", import.meta.url));
  const githubApi = new Promise<string>(resolve => {
    github.addEventListener("message", event => {
      if (typeof event.data === "string") {
        resolve(event.data);
      }
    }, { once: true });
  });
  let githubUrl = "";

  github.postMessage({ "/repos/jdx/mise/releases": miseReleases });
  const fixtureMarker = join(root, ".compiled-office-test");

  writeFileSync(fixtureMarker, import.meta.url);

  const bin = join(root, "bin");
  const exe = join(bin, "office");
  const variant = join(root, "distribution/target/office");
  const marker = `import {appendFileSync} from "node:fs"; appendFileSync(process.env.PROBE, "imported\\n");`;

  beforeAll(async () => {
    githubUrl = await githubApi;
    mkdirSync(bin);
    // An office installs `effect` for its Bun scripts, at the version office pins: the checkout's
    // copy, above every fixture office, stands for that install.
    mkdirSync(join(root, "node_modules"));
    symlinkSync(toolPath("node_modules/effect"), join(root, "node_modules/effect"));
    await fixtureExecutable(exe);
    const gitPath = Bun.which("git");

    if (!gitPath) {
      throw new Error("git required for the pinned package fixture");
    }

    symlinkSync(gitPath, join(bin, "git"));
    // Only the unrelated health checks get stand-ins: an empty list of containers and tool versions.
    write(join(bin, "docker"), '#!/bin/sh\ncase "$*" in "compose "*" ps --status running --format {{.Service}}") exit 0;; *) exit 1;; esac\n', 0o755);

    for (const name of ["sops", "age", "age-keygen"]) {
      write(join(bin, name), '#!/bin/sh\n[ "$1" = --version ] && echo 1.0.0\n', 0o755);
    }

    if (!second) {
      return;
    }

    // Build a second distribution, without modifying the checkout's packages or template.
    const dist = join(root, "distribution");
    const checkout = toolPath(".");
    git(["init", "-q", dist]);

    for (const path of ["src", "packages", "sdk", "template", "compose.yaml", "LICENSE", "package.json", "tsconfig.json"]) {
      cpSync(join(checkout, path), join(dist, path), { recursive: true });
    }
    writePackage(join(dist, "packages/arrival/office.ts"), definitionText(`{}`, `${marker}`));
    const aws = join(dist, "packages/aws-emulator/office.ts");
    write(aws, read(aws).replace("if (!ctx.settings.source_reference) {\n      return;\n    }", 'throw Error("changed built-in collector");'));
    const commands = join(dist, "packages/references/office.ts");
    write(commands, read(commands).replace("result: listReferences }", 'result(inputs) { console.error("variant package handler"); return listReferences(inputs); } }'));
    const changed = join(dist, "packages/artifact-share");
    write(join(changed, "office.ts"), definitionText('{ namespace: title }', 'import title from "./missing.ts";'));
    write(join(changed, "plugin/index.ts"), "// replacement");
    const template = join(dist, "template/office/office.yaml");
    write(template, `${read(template)}  - name: artifact-share\n`);
    commit(dist);
    symlinkSync(join(checkout, "node_modules"), join(dist, "node_modules"));
    const built = Bun.spawnSync([process.execPath, "src/build.ts"], { cwd: dist, env: { ...process.env, HOME: root } });
    expect(built.exitCode, built.stderr.toString()).toBe(0);
  }, 60_000);

  afterAll(() => {
    github.terminate();
    if (read(fixtureMarker) !== import.meta.url) {
      throw new Error(`refusing cleanup of unmarked fixture ${root}`);
    }
    rmSync(root, { recursive: true, force: true });
  });

  // Exercise the installed bundle through the same prompt hook that writes the session entry.
  async function prompt(dir: string, folder: string) {
    const entries = await promptEntries(dir, folder);

    return entries.office ?? "";
  }

  /**
   * Runs the prompt hooks of the office's installed OpenCode plugin bundles named in `plugins` for
   * one session in `folder`, returning every entry they attach, by key.
   */
  async function promptEntries(dir: string, folder: string, plugins: ReadonlyArray<string> = ["office"]) {
    const hooks: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
    const registered = { dispose: Effect.void };
    const entries: Record<string, string> = {};
    const closes: Array<() => Promise<void>> = [];
    const path = process.env.PATH;

    // The office plugin asks the `office` on the server's PATH: here, the compiled one.
    process.env.PATH = `${bin}:${path}`;

    const location = Schema.decodeUnknownSync(Location.Info)({ directory: folder, project: { id: "fixture", directory: folder, canonical: folder } });

    // What every plugin a test names here calls, so one context starts each.
    const context: OfficeHost & ReposHost & ReferencesHost & ExecutorHost = {
      location,
      session: {
        hook: (name, handler) => Effect.sync(() => {
          expect(String(name)).toBe("prompt");
          hooks.push(hookHandler(name, handler));

          return registered;
        }),
        instructions: { entry: {
          list: () => Effect.succeed([]),
          put: (entry) => Effect.sync(() => {
            expect(typeof entry.value).toBe("string");
            entries[entry.key] = String(entry.value);
          }),
          remove: (entry) => Effect.sync(() => { delete entries[entry.key]; }),
        } },
        compact: () => Effect.die("not called"),
      },
      skill: { transform: () => Effect.succeed(registered), list: () => Effect.succeed({ data: [], location }), reload: () => Effect.void },
      mcp: { transform: () => Effect.succeed(registered), reload: () => Effect.void },
      tool: { transform: () => Effect.succeed(registered) },
    };

    try {
      for (const name of plugins) {
        closes.push(await startPlugin(await importPlugin<typeof context>(join(dir, ".opencode/plugins", name, "index.js")), context));
      }

      const event = { prompt: promptEvent("ses_fixture") };

      for (const hook of hooks) {
        await Effect.runPromise(hook(event));
      }

      return entries;
    } finally {
      process.env.PATH = path;
      for (const close of closes) {
        await close();
      }
    }
  }

  function fixture(name: string) {
    const dir = join(root, name);
    const home = join(root, `${name}-home`);
    const registry = join(home, "registry");

    mkdirSync(home);

    pinnedMise(registry);

    const probe = join(home, "imports");

    const env = {
      HOME: home, PATH: `${home}/bin:${bin}:${registry}`, NO_COLOR: "1", TMPDIR: root, GIT_ALLOW_PROTOCOL: "file",
      DOCKER_HOST: `unix://${home}/absent.sock`, DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/absent-bus`,
      OFFICE_MACHINE_RECORD: join(home, "record.json"), OFFICE_MISE_CONFIG_DIR: join(home, "mise"), OFFICE_MACHINE_DIR: join(home, "machine"),
      OFFICE_APP_CONFIG_DIR: join(home, "app"), OFFICE_APP_PANELS_DIR: join(home, "panels"), OFFICE_SYSTEMD_USER_DIR: join(home, "units"), PROBE: probe,
      // Only loopback answers: any request elsewhere fails instead of reaching a live service.
      OFFICE_GITHUB_API_URL: githubUrl, HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
    };

    const run = (binary: string, status: number, ...args: Array<string>) => {
      const result = Bun.spawnSync([binary, ...args], { cwd: root, env });
      const output = result.stdout.toString() + result.stderr.toString();

      expect(result.exitCode, output).toBe(status);

      return output;
    };

    const config = join(dir, "office.yaml");

    if (initialize) {
      run(exe, 0, "init", dir);
    } else {
      write(config, `name: ${name}
tools: {sfw: {enabled: false}}
packages:
`);
    }
    const lock = join(dir, "office.lock");

    // Desired releases of the built-ins' shared tools, so the office's sync asks mise for none.
    writeFileSync(lock, `${existsSync(lock) ? read(lock) : ""}${sharedToolsLock("  npm:agent-browser: { version: 0.43.0 }", "  core:bun: { version: 1.4.4 }", "  aqua:aws/aws-cli: { version: 2.40.4 }", "  aqua:pre-commit/pre-commit: { version: 4.7.0 }", "  aqua:gitleaks/gitleaks: { version: 8.30.1 }")}`);
    // The office as far as office check looks before office up: the machine is its own, Socket
    // Firewall is off (office up would install it), Browse is a stand-in, and the office package's
    // jobs are off (office up would set their timers). The template selects executor, whose `up`
    // needs the office's Executor: a test selects it itself.
    const officeName = /^name: (.*)$/m.exec(read(config))?.[1];
    // Gives the machine to the office at `office`, with this name: the files the record lists go with it.
    const manage = (office: string) => {
      if (existsSync(env.OFFICE_MACHINE_RECORD)) {
        for (const file of Schema.decodeUnknownSync(MachineFiles)(read(env.OFFICE_MACHINE_RECORD)).files) {
          rmSync(file.path, { force: true });
        }
      }

      writeFileSync(env.OFFICE_MACHINE_RECORD, JSON.stringify({ office: { name: officeName, dir: office }, consented: "fixture", files: [] }));
    };

    manage(dir);
    write(join(home, ".local/bin/browse"), "#!/bin/sh\n", 0o755);
    write(join(home, ".opencode/bin/opencode"), "#!/bin/sh\nexit 0\n", 0o755);
    const initial = read(config).replace(/^opencode:\n {2}url: \S+\n/m, "").replace(/^ {2}- name: executor\n/m, "").replace(/^ {2}sfw: (\S+)$/m, "  sfw: { version: $1, enabled: false }");
    const quietJobs = "  - name: cron\n    settings: {overrides: {package.references.update: {enabled: false}, package.office.upgrade-tools: {enabled: false}, package.opencode.upgrade: {enabled: false}}}\n";

    writeFileSync(config, initial + quietJobs);
    const cli = (status: number, ...args: Array<string>) => run(exe, status, "--office", dir, ...args);
    const newer = (status: number, ...args: Array<string>) => run(variant, status, "--office", dir, ...args);

    // A test that selects cron itself says which jobs apply.
    return { dir, home, env, probe, cli, newer, run, manage, select: (entries: string) => write(config, initial + (/^ {2}- name: cron$/m.test(entries) ? "" : quietJobs) + entries) };
  }

  /**
   * The references the references package's sync last recorded in .office/data/references/resolved.json,
   * one per line as `office references list` prints them. That command gathers packages live, so
   * tests of what sync applied read the file.
   */
  function published(dir: string) {
    return Result.getOrThrow(parseResolved(read(join(dir, ".office/data/references/resolved.json")))).map(row => `${row.name}\t${row.url}${row.ref ? ` @ ${row.ref}` : ""}\t${row.owner === "office.yaml" ? row.owner : `package ${row.owner}`}\n`).join("");
  }

  /** A handle with the references registry's id: handles match by id. */
  const references = 'const references = Registry.define({id: "references", schema: Schema.Struct({})});';

  /** A definition adding one reference in its setup; `after` is statements its setup's generator runs next. */
  function collector(url: string, ref = "main", after = "") {
    const value = JSON.stringify({ name: "docs", url, ref });

    return definitionText(`{setup: ctx => Effect.gen(function* () {yield* references.add(ctx, ${value});${after}})}`, references);
  }

  /** Pause this invocation after real Git finished each network fetch, before Office can apply. `GIT_LOG` logs every Git command of a process with its folder. */
  async function pausedRefresh(f: ReturnType<typeof fixture>, count = 1) {
    const gate = mkdtempSync(join(root, "fetch-gate-"));
    write(join(f.home, "bin/git"), `#!/bin/sh
  set -eu
  if [ -n "\${GIT_LOG:-}" ]; then echo "$PWD $*" >> "$GIT_LOG"; fi
  if [ "$1" != fetch ] || [ -z "\${FETCH_GATE:-}" ]; then exec "${bin}/git" "$@"; fi
  "${bin}/git" "$@"
  : > "$FETCH_GATE/\${PWD##*/}"
  while [ ! -f "$FETCH_GATE/go" ]; do /bin/sleep 0.02; done
  `, 0o755);

    const process = Bun.spawn([exe, "--office", f.dir, "references", "update"], {
      cwd: f.dir, env: { ...f.env, FETCH_GATE: gate }, stdout: "pipe", stderr: "pipe",
    });

    const output = Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text()]);

    for (let i = 0; i < 500 && readdirSync(gate).length < count && process.exitCode === null; i++) {
      await Bun.sleep(20);
    }

    if (readdirSync(gate).length !== count) {
      write(join(gate, "go"), "");
      process.kill();
      throw new Error(`fetch barrier not reached: ${(await output).join("")}`);
    }

    return {
      async resume(expected: number) {
        write(join(gate, "go"), "");
        const status = await process.exited;
        const text = (await output).join("");
        expect(status, text).toBe(expected);

        return text;
      },
      interrupt() { process.kill("SIGINT"); },
      /** Kills Office alone, leaving its paused Git fetch running; `release` lets that fetch finish. */
      async kill() {
        process.kill("SIGKILL");
        await process.exited;
      },
      release() { write(join(gate, "go"), ""); },
    };
  }


  return { root, bin, exe, variant, marker, write, read, commit, prompt, promptEntries, fixture, collector, pausedRefresh, published };
}

export type DefinitionFixture = ReturnType<ReturnType<typeof definitionFixture>["fixture"]>;
