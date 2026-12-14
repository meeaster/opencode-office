import { dirname, isAbsolute, join, resolve } from "node:path";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess } from "effect/process";

import { machineFolders } from "../features/machine/paths.ts";
import { bootstrapTools } from "../features/tools/bootstrap.ts";
import { runGit } from "../git.ts";
import { machineEnvironment, path, tmpdir } from "../lib/env.ts";
import { manifestProblem } from "./graph.ts";
import type { Graph } from "./graph.ts";
import { core, outside, problem, readManifest } from "./policy.ts";
import type { Policy } from "./policy.ts";

/** The pnpm the launcher runs and the Socket Firewall it runs it behind. */
export type BootstrapTools = { sfw: string; pnpm: string; sshAuthSock?: string };


export const bootstrap = Effect.fn("project.bootstrap")(function* (policy: Policy, options: { tools?: BootstrapTools; installDeps?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const folders = yield* machineFolders;
  const wrapper = join(folders.machineDir, "sfw/bin");
  const candidates = (yield* path).split(":").filter(dir => outside(policy.root, dir) && resolve(dir) !== wrapper);
  const tools: BootstrapTools = options.tools ?? (yield* bootstrapTools(policy.root, options.installDeps === true));
  const { pnpm, sfw } = tools;
  const executables = [pnpm, sfw];
  if (!executables.every(file => outside(policy.root, file) && !file.includes(":")) || !pnpm.endsWith("/pnpm")) {
    return yield* problem(`Refusing bootstrap tools inside the project: ${executables.join(", ")}`);
  }
  for (const executable of executables) {
    if (!(yield* fs.exists(executable)) || !outside(policy.root, yield* fs.realPath(executable))) {
      return yield* problem(`Missing or project-local bootstrap tool: ${executable}`);
    }
  }
  const PATH = [dirname(pnpm), "/usr/bin", "/bin", ...candidates].join(":");
  const env = {
    ...yield* machineEnvironment, PATH, TMPDIR: yield* tmpdir, GIT_TERMINAL_PROMPT: "0",
    CI: "true", pnpm_config_pm_on_fail: "error", pnpm_config_ignore_scripts: "true", pnpm_config_ignore_pnpmfile: "true",
    SSH_AUTH_SOCK: tools.sshAuthSock,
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
