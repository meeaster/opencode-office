import { expect, setDefaultTimeout } from "bun:test";
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { standardProgram, typedProject } from "../../../../test/support/typed-project.ts";

setDefaultTimeout(30_000);

export function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export const rootConfig = `{
  // The office owner's comment.
  "commands": { "scope-setting": { "description": "office-default", "template": "Office" } },
}`;

export const repoConfig = `{
  // The working repository owner's comment.
  "commands": { "scope-setting": { "description": "builder-override", "template": "Builder" } },
  "plugins": [{ "package": "../extensions/local", "options": {"token": "hidden-option"} }],
}`;

/** A plugin that records its import in SCOPE_IMPORTS and registers one command. */
export function command(name: string) {
  return `import {appendFileSync} from "node:fs";
    appendFileSync(process.env.SCOPE_IMPORTS, "${name}\\n");
    export default {id:"${name}", async setup(ctx) {
      await ctx.command.transform(editor => editor.add({name:"${name}", description:"scope fixture", async execute() {}}))
    }};`;
}

export function gitAt(dir: string, env: Record<string, string>, ...args: Array<string>) {
  const res = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: dir, env });
  expect(res.exitCode, res.stderr.toString()).toBe(0);

  return res.stdout.toString().trim();
}

/** Every entry under `dir` with its mode and contents, and the folder's own inode and mode. */
export function snapshot(dir: string) {
  const entries: Record<string, string> = {};

  const walk = (folder: string) => {
    for (const name of readdirSync(join(dir, folder)).sort()) {
      const path = join(folder, name);
      const info = lstatSync(join(dir, path));

      if (info.isDirectory()) {
        entries[path] = `folder ${info.mode}`;
        walk(path);
      } else {
        entries[path] = `${info.mode} ${readFileSync(join(dir, path), "base64")}`;
      }
    }
  };

  walk("");
  const { ino, mode } = statSync(dir);

  return { ino, mode, entries };
}

export async function fixture() {
  const project = await typedProject();
  const { dir, home, env } = project;
  const builder = join(dir, "repos/builder");
  const repo = join(builder, "sample");
  const imports = join(home, "imports");
  Object.assign(env, { SCOPE_IMPORTS: imports });
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(dir, "repos/sibling"), { recursive: true });

  // Two working repositories at the office's root, and a repository nested in one of them.
  for (const checkout of [builder, repo, join(dir, "repos/sibling")]) {
    expect(Bun.spawnSync(["git", "init", "-q", checkout], { env }).exitCode).toBe(0);
  }

  const select = (edition?: string, remote?: string, endpoint?: string) => {
    const opencode = {
      plugins: remote ? [{ name: "imported", repo: remote }] : [],
      server: endpoint ? { url: endpoint } : undefined,
    };
    project.write("office.ts", standardProgram(
      edition ? 'import { Common } from "@fixture/local";' : "",
      edition ? `yield* Common({ edition: ${JSON.stringify(edition)} });` : "",
      JSON.stringify({ opencode }),
    ));
  };
  select();
  project.write("packages/local/index.ts", `
    import { Effect, Schema } from "effect";
    import { Package } from "@office/core/sdk";
    import { opencode } from "@office/core/opencode/handles";
    import { appendFileSync } from "node:fs";
    export const Common = Package.declare(import.meta.url, { id: "common", description: "Fixture" }, Package.define({
      settings: Schema.Struct({ edition: Schema.String }),
      setup: ctx => Effect.gen(function* () {
        appendFileSync(process.env.SCOPE_IMPORTS, "setup\\n");
        const { edition } = ctx.settings;
        if (edition === "none") return;
        if (edition !== "panel") yield* opencode.plugins.add(ctx, { directory: edition === "basic" ? "plugin" : "extensions/server" });
        if (edition === "duplicate") yield* opencode.plugins.add(ctx, { directory: "plugin" });
        if (edition !== "basic" && edition !== "server") yield* opencode.panels.add(ctx, { file: edition === "escape" ? "../outside.cjs" : edition === "missing" ? "missing.cjs" : "desktop/built.cjs" });
      }),
    }));
  `);
  write(join(dir, "packages/local/plugin/index.js"), command("shared-command"));
  write(join(dir, "packages/local/extensions/server/index.js"), command("custom-command"));
  write(join(dir, "packages/local/desktop/built.cjs"), "// custom panel");
  write(join(dir, ".opencode/opencode.jsonc"), rootConfig);
  write(join(builder, ".opencode/opencode.jsonc"), repoConfig);
  write(join(builder, "extensions/local/index.js"), command("builder-command"));
  write(join(builder, ".opencode/plugins/independent.js"), command("native-command"));
  write(join(repo, "opencode.json"), '{"commands":{"scope-setting":{"description":"direct-repo","template":"Repo"}}}');

  const run = async (args: Array<string>, status = 0, cwd = dir) => {
    const proc = Bun.spawn([project.exe, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stdout + stderr).toBe(status);
    return stdout + stderr;
  };
  return { ...project, builder, repo, imports, select, run };
}

export type ScopeFixture = Awaited<ReturnType<typeof fixture>>;

/** A Git remote holding `files` in one commit, selected as the plugins: entry `imported`. */
export function pluginRemote(f: ScopeFixture, files: Record<string, string>) {
  const remote = join(f.home, "remote");

  for (const [name, text] of Object.entries(files)) {
    write(join(remote, name), text);
  }
  gitAt(remote, f.env, "init", "-q");
  gitAt(remote, f.env, "add", ".");
  gitAt(remote, f.env, "commit", "-qm", "plugin");
  f.select(undefined, remote);

  return remote;
}
