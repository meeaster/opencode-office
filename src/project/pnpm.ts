import { dirname, isAbsolute, join, resolve } from "node:path";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { machineFolders } from "../features/machine/paths.ts";
import { runGit } from "../git.ts";
import { machineEnvironment, path, tmpdir } from "../lib/env.ts";
import { manifestProblem } from "./graph.ts";
import type { Graph } from "./graph.ts";
import { core, pnpmVersion, problem, readManifest } from "./policy.ts";
import type { Policy } from "./policy.ts";

export type BootstrapTools = { sfw: string; pnpm: string; sshAuthSock?: string };

const outside = (root: string, file: string) => isAbsolute(file) && resolve(file) !== root && !resolve(file).startsWith(`${root}/`) && !file.includes("/node_modules/");

export const bootstrap = Effect.fn("project.bootstrap")(function* (policy: Policy, tools?: BootstrapTools) {
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* machineFolders;
  const wrapper = join(folders.machineDir, "sfw/bin");
  const candidates = (yield* path).split(":").filter(dir => outside(policy.root, dir) && resolve(dir) !== wrapper);
  const findTool = Effect.fnUntraced(function* (name: string, dirs: Array<string>) {
    for (const dir of dirs) {
      const file = join(dir, name);
      if ((yield* fs.exists(file)) && outside(policy.root, yield* fs.realPath(file))) {
        return file;
      }
    }
    return yield* problem(`Missing external ${name}; install Socket Firewall and pnpm ${pnpmVersion} before office install`);
  });
  const sfw = tools?.sfw ?? (yield* findTool("sfw", [join(folders.machineDir, "sfw"), ...candidates]));
  const pnpm = tools?.pnpm ?? (yield* findTool("pnpm", candidates));
  if (!outside(policy.root, pnpm) || !outside(policy.root, sfw) || ![pnpm, sfw].every(file => !file.includes(":")) || !pnpm.endsWith("/pnpm")) {
    return yield* problem(`Install external Socket Firewall and pnpm ${pnpmVersion} before office install`);
  }
  for (const executable of [pnpm, sfw]) {
    if (!(yield* fs.exists(executable)) || !outside(policy.root, yield* fs.realPath(executable))) {
      return yield* problem(`Missing or project-local bootstrap tool: ${executable}`);
    }
  }
  const PATH = [dirname(pnpm), "/usr/bin", "/bin", ...candidates].join(":");
  const env = {
    ...yield* machineEnvironment, PATH, TMPDIR: yield* tmpdir, GIT_TERMINAL_PROMPT: "0", SSH_AUTH_SOCK: tools?.sshAuthSock,
    CI: "true", pnpm_config_pm_on_fail: "error", pnpm_config_ignore_scripts: "true", pnpm_config_ignore_pnpmfile: "true",
  };
  const screened = Effect.fnUntraced(function* (step: string, args: Array<string>) {
    const child = yield* ChildProcess.make(sfw, ["pnpm", ...args], { cwd: "/", stdin: "ignore", detached: false, env, extendEnv: false });
    const [status, stdout, stderr] = yield* Effect.all([child.exitCode, Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))], { concurrency: "unbounded" });
    if (status !== 0) {
      const code = /ERR_PNPM_[A-Z_]+/.exec(`${stdout}\n${stderr}`)?.[0];
      const blocked = /blocked [\w-]+ package:/.test(`${stdout}\n${stderr}`);
      const repos = [...new Set([...policy.git.values()].map(source => source.repo))].join(", ");
      return yield* problem(`Screened pnpm ${step} failed (${blocked ? "Socket Firewall refused download" : code ?? status}); check peers, lock and access to ${repos}, then retry office install`);
    }
    return stdout.trim();
  }, Effect.scoped);
  if ((yield* screened("version", ["--version"])) !== pnpmVersion) {
    return yield* problem(`Use pnpm ${pnpmVersion} with this launcher`);
  }
  const run = (dir: string, ...args: Array<string>) => screened(args[0], ["--dir", dir, "--pm-on-fail=error", "--config.ignore-pnpmfile=true", "--config.ignore-scripts=true", ...args]);

  const checkPolicy = Effect.fnUntraced(function* (dir: string) {
    const age = yield* run(dir, "config", "get", "minimumReleaseAge");
    if (age !== String(policy.minimumReleaseAgeHours * 60)) {
      return yield* problem("Effective pnpm minimumReleaseAge differs from pnpm-workspace.yaml; remove the conflicting setting");
    }
  });
  const checkCore = Effect.fnUntraced(function* (graph: Graph) {
    const repo = policy.git.get(core);
    const target = graph.targets.get(core);
    if (!repo || !target) {
      return yield* problem(`Missing ${core}`);
    }
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "office-core-" });
    const git = Effect.fnUntraced(function* (...args: Array<string>) {
      const result = yield* runGit(args, dir, { PATH });
      if (result.status !== 0) {
        return yield* problem(`Cannot read ${repo.repo} at ${graph.coreRevision} (git ${args[0]}); check access and retry`);
      }
      return result.stdout;
    });
    yield* git("init", "--bare", "--template=");
    yield* git("fetch", "--no-tags", "--depth=1", repo.repo, graph.coreRevision);
    const text = yield* git("show", `${graph.coreRevision}:package.json`);
    const manifest = yield* Effect.fromResult(readManifest(text, `${core} ${graph.coreRevision}`));
    const issue = manifestProblem(target, manifest, graph);
    if (issue) {
      return yield* problem(issue);
    }
  });
  return { run, checkCore, checkPolicy };
});
