import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BuildSpec } from "../core/types.ts";
import { ownerGone, ownerMarker, temporaryRoot } from "./lifecycle.ts";
import { maxBuilds, reviewDir } from "../core/lens-sessions.ts";
import { sha256 } from "../core/identity.ts";
import { object } from "../core/parse.ts";
import { redact } from "./redaction.ts";

const label = "office-evals.owner";
export const repoDir = "/work/repo";
const homeDir = "/home/builder";
/** OpenCode's own home. The commands it runs get the other one, so theirs can't be mistaken for it. */
export const sessionHome = "/home/session";
const commandHook = (hooks: string) => `import { Plugin } from "@opencode/plugin";
export default Plugin.define({ id: "eval-commands", async setup(ctx) {${hooks}
  await ctx.shell.hook("create.before", ({ env }) => {
    for (const name of Object.keys(env)) if (/^(OPENCODE|XDG|CLAUDE|ANTHROPIC)_/.test(name)) delete env[name];
    Object.assign(env, { HOME: "${homeDir}", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1" });
  });
} });
`;
/**
 * Give an agent's commands an environment without the paths of the OpenCode that runs them. A
 * feature under test can start OpenCode itself. With the session's own database that second server
 * would take over the live session, and even a careful agent moves only the folders it knows of.
 */
export function separateCommands(home: string, guidance?: string) {
  const dir = join(home, "config/opencode/plugins/eval-commands");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.js"), commandHook(guidance ? roleHooks(guidance) : ""));
}
// The child runs asynchronously. Compare actual worktree contents around each
// parent shell, including new files, without disturbing the builder's index.
const roleHooks = (guidance: string) => `
  const {execFileSync}=await import("node:child_process");
  const {appendFileSync}=await import("node:fs");
  const log=process.env.HOME+"/shell-checks";
  const tree=()=>execFileSync("sh",["-ec",[
    "export GIT_INDEX_FILE=$(mktemp -d)/index",
    "trap 'rm -f \\"$GIT_INDEX_FILE\\"; rmdir \\"$(dirname \\"$GIT_INDEX_FILE\\")\\"' EXIT",
    "git read-tree HEAD",
    "git add -A",
    "git write-tree"
  ].join("; ")],{cwd:"${repoDir}",encoding:"utf8"}).trim();
  const active=new Map();
  appendFileSync(log,"ready\\n");
  await ctx.tool.hook("execute.before",event=>{
    if(event.tool==="subagent"){
      if(event.agent!=="orchestrator"||event.input.agent!=="builder")throw Error("Only the orchestrator may brief the builder");
      delete event.input.model;
      event.input.prompt += "\\n\\n"+${JSON.stringify(guidance)};
    }
    if(event.agent==="orchestrator"&&["edit","patch","write"].includes(event.tool)){
      appendFileSync(log,"edit\\n");
      throw Error("Only the builder may edit files");
    }
    if(event.agent==="orchestrator"&&event.tool==="shell"){
      appendFileSync(log,"start\\n");
      active.set(event.id,tree());
    }
  });
  await ctx.tool.hook("execute.after",event=>{
    if(event.agent==="orchestrator"&&event.tool==="shell"){
      const before=active.get(event.id),after=tree();
      const paths=before===after?[]:execFileSync("git",["diff","--no-renames","--name-only","-z",before,after],{cwd:"${repoDir}",encoding:"utf8",maxBuffer:16*1024*1024}).split("\\0").filter(Boolean);
      appendFileSync(log,(paths.length?JSON.stringify({command:event.input.command,paths}):"clean")+"\\n");
      active.delete(event.id);
    }
  });
`;
const base = "/evals/base.git";
const patchLimit = 20 * 1_048_576;

type Options = { input?: Blob | ReadableStream; seconds?: number; maxBytes?: number };
async function attempt(args: Array<string>, options: Options = {}) {
  const child = Bun.spawn(["docker", ...args], {
    stdin: options.input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: (options.seconds ?? 120) * 1000,
    killSignal: "SIGKILL",
    maxBuffer: options.maxBytes,
    // A terminal interrupt must not reach cleanup.
    detached: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout: Buffer.from(stdout), stderr, exitCode };
}
async function docker(args: Array<string>, options?: Options) {
  const result = await attempt(args, options);
  if (result.exitCode !== 0) {
    throw Error(`docker ${args[0]} failed: ${redact(result.stderr).trim().slice(-600)}`);
  }
  return result.stdout.toString().trim();
}
function owned(...args: Array<string>) {
  return ["--label", `${label}=${ownerMarker()}`, ...args];
}
const kinds = [
  { list: ["ps", "-a"], inspect: ["inspect"], remove: ["rm", "-fv"] },
  { list: ["network", "ls"], inspect: ["network", "inspect"], remove: ["network", "rm"] },
  {
    list: ["image", "ls"],
    inspect: ["image", "inspect"],
    remove: ["image", "rm", "-f", "--no-prune"],
  },
];
// A killed runner can leave containers behind. Remove only those whose owner is gone.
// Listing images is slow, so a command that starts no build looks at them only after finding more.
export async function sweepContainers(images = true) {
  let gone = 0,
    left = 0;
  const listed = (list: Array<string>) =>
    docker([...list, "-q", "--no-trunc", "--filter", `label=${label}`]);
  const early = await Promise.all(
    kinds.map(({ list }) => (list[0] === "image" ? undefined : listed(list))),
  );
  for (const [i, { list, inspect, remove }] of kinds.entries()) {
    if (list[0] === "image" && !images && !gone) {
      continue;
    }
    const ids = early[i] ?? (await listed(list));
    for (const id of new Set(ids.split("\n").filter(Boolean))) {
      const found = await attempt([...inspect, id]);
      const marker = new RegExp(`"${label}": "(\\d+:\\d+)"`).exec(found.stdout.toString())?.[1];
      if (marker && ownerGone(marker)) {
        const { exitCode } = await attempt([...remove, id]);
        gone += exitCode === 0 ? 1 : 0;
        left += exitCode === 0 ? 0 : 1;
      }
    }
  }
  return left;
}
async function removed(...targets: Array<{ remove: Array<string>; inspect: Array<string> }>) {
  let clean = true;
  for (const { remove, inspect } of targets) {
    await attempt(remove);
    clean &&= (await attempt(inspect)).exitCode !== 0;
  }
  return clean ? ("removed" as const) : ("failed" as const);
}
const container = (id: string) => ({ remove: ["rm", "-fv", id], inspect: ["inspect", id] });
const image = (id: string) => ({
  // Pruning would also delete the untagged image this one was made from, which others still use.
  remove: ["image", "rm", "-f", "--no-prune", id],
  inspect: ["image", "inspect", id],
});

// Untrusted code gets no capabilities, no new privileges and bounded resources.
function confined(limits: BuildSpec["limits"], network: string) {
  return [
    "--pull=never",
    "--init",
    "--user=1000:1000",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--log-driver=none",
    "--pids-limit=2048",
    `--memory=${limits.memoryMiB}m`,
    `--memory-swap=${limits.memoryMiB}m`,
    `--cpus=${limits.cpus}`,
    `--network=${network}`,
    "--workdir=/",
    "-e",
    `HOME=${homeDir}`,
  ];
}
const cleanGit = "GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null";

export type Versions = { opencode: string; claude: string | null };
const askVersions = `export HOME=/tmp/version; echo "opencode $(opencode --version)"
if command -v claude > /dev/null; then echo "claude $(claude --version)"; fi; rm -rf /tmp/version`;
export const versionIn = (text: string) => /\d+\.\d+\.\d+[\w.-]*/.exec(text)?.[0] ?? null;
function readVersions(text: string): Versions {
  const of = (name: string) =>
    versionIn(text.split("\n").find((l) => l.startsWith(name + " ")) ?? "");
  const opencode = of("opencode");
  if (!opencode) {
    throw Error("The build image has no working OpenCode");
  }
  return { opencode, claude: of("claude") };
}
/** The agent versions in an image, before anything is prepared from it. */
export async function imageVersions(id: string) {
  await requireImage(id);
  return readVersions(
    await docker([
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      "--user=1000:1000",
      ...owned(id, "sh", "-c", askVersions),
    ]),
  );
}
export async function requireImage(id: string) {
  if ((await attempt(["image", "inspect", id])).exitCode !== 0) {
    throw Error(`Missing local build image ${id}`);
  }
}

function sourceTree(repo: string, commit: string) {
  return execFileSync(
    "git",
    ["-C", repo, "rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`],
    { encoding: "utf8" },
  ).trim();
}
function exportSource(repo: string, tree: string) {
  const parent = temporaryRoot("workspace");
  const dir = join(parent, "source");
  const git = (...args: Array<string>) =>
    execFileSync("git", ["-C", repo, "-c", "core.autocrlf=false", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_INDEX_FILE: join(parent, "index") },
    }).trim();
  try {
    git("read-tree", tree);
    // git archive would apply export-ignore and drop files.
    git("checkout-index", "--all", `--prefix=${dir}/`);
    return { dir, tree, [Symbol.dispose]: () => rmSync(parent, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(parent, { recursive: true, force: true });
    throw error;
  }
}
function pack(dir: string, owner: number) {
  return Bun.spawn(
    ["tar", `--owner=${owner}`, `--group=${owner}`, "--numeric-owner", "-cf", "-", "-C", dir, "."],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  ).stdout;
}

/** One image per case: pinned source as a single new commit, plus prepared dependencies. */
export async function prepare(repo: string, commit: string, build: BuildSpec, archive?: string) {
  const ready = await stage(repo, sourceTree(repo, commit), build, archive);
  return { ...ready, dispose: () => removed(image(ready.image)) };
}

async function stage(
  repo: string,
  treeId: string,
  build: BuildSpec,
  archive?: string,
  review?: { labels: Array<string>; tag: string },
) {
  using source = exportSource(repo, treeId);
  const id = await docker([
    "run",
    "-d",
    "--pull=never",
    "--init",
    "--user=0:0",
    "--network=none",
    "--log-driver=none",
    ...owned(build.image, "sleep", "3600"),
  ]);
  try {
    const run = commands(id);
    await run(
      0,
      `mkdir -p ${repoDir} ${homeDir} ${sessionHome} /evals; chown 1000:1000 /work ${repoDir} ${homeDir} ${sessionHome}; chmod 1777 /tmp`,
    );
    await run(1000, `tar -xf - -C ${repoDir}`, pack(source.dir, 1000));
    const who = "Office Evals <evals@example.invalid>";
    const tree = await run(
      1000,
      `cd ${repoDir}; export HOME=/tmp ${cleanGit}
git init -q -b main; git add -A -f; tree=$(git write-tree)
commit=$(printf 'tree %s\\nauthor ${who} 946684800 +0000\\ncommitter ${who} 946684800 +0000\\n\\nStarting point\\n' "$tree" | git hash-object -t commit -w --stdin)
git update-ref refs/heads/main "$commit"; echo "$tree"`,
    );
    if (tree !== source.tree) {
      throw Error("The exported source does not match the pinned commit (submodules or filters?)");
    }
    await run(0, `cp -r ${repoDir}/.git ${base}; chown -R 0:0 ${base}`);
    // An agent can start Claude Code itself, which has its own web tools.
    await run(
      0,
      "mkdir -p /etc/claude-code; cat > /etc/claude-code/managed-settings.json; chmod -R a+rX /etc/claude-code",
      new Blob([JSON.stringify({ permissions: { deny: ["WebSearch", "WebFetch"] } })]),
    );
    if (archive) {
      await run(1000, `tar -xf - -C ${repoDir}`, Bun.file(archive));
      const changed = await run(
        1000,
        `cd ${repoDir}; export HOME=/tmp ${cleanGit}; git status --porcelain | head -5`,
      );
      if (changed) {
        throw Error(`Dependencies must be ignored by the repository: ${changed}`);
      }
    }
    const versions = readVersions(await run(1000, askVersions));
    if (review) {
      await layout(run, review.labels);
    }
    const target = review
      ? [
          "--change",
          `LABEL ${label}=cache`,
          "--change",
          `LABEL office-evals.layout=${review.tag}`,
          id,
          review.tag,
        ]
      : ["--change", `LABEL ${label}=${ownerMarker()}`, id];
    const image = await docker(["commit", ...target], { seconds: 1800 });
    return { image, tree, versions };
  } finally {
    await removed(container(id));
  }
}

function commands(id: string) {
  return (user: number, script: string, input?: Options["input"]) =>
    docker(["exec", ...(input ? ["-i"] : []), "-u", `${user}:${user}`, id, "sh", "-euc", script], {
      input,
      seconds: 1200,
    });
}
export type Prepared = Awaited<ReturnType<typeof prepare>>;

/** The provider as seen by a builder: names that resolve to one gateway container. */
export type Route = { hosts: Array<string>; script: string; env?: string; egress: boolean };
async function openNetwork(from: string, route: Route) {
  const name = `office-evals-${crypto.randomUUID()}`;
  await docker([
    "network",
    "create",
    "--internal",
    // Without this, Docker gives the host an address on the network.
    "-o",
    "com.docker.network.bridge.gateway_mode_ipv4=isolated",
    ...owned(name),
  ]);
  const targets = [{ remove: ["network", "rm", name], inspect: ["network", "inspect", name] }];
  const dispose = () => removed(...targets);
  try {
    const id = await docker([
      "create",
      "--pull=never",
      "--init",
      "--user=65534:65534",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--memory=512m",
      "--pids-limit=128",
      `--network=${name}`,
      "-e",
      "HOME=/tmp",
      ...(route.env ? ["-e", route.env] : []),
      ...owned(from, "bun", "--no-install", "--no-env-file", `/${basename(route.script)}`),
    ]);
    targets.unshift(container(id));
    const script = Bun.spawn(
      ["tar", "--mode=0644", "-cf", "-", "-C", dirname(route.script), basename(route.script)],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    await docker(["cp", "-", `${id}:/`], { input: script.stdout });
    if (route.egress) {
      await docker(["network", "connect", "bridge", id]);
    }
    await docker(["start", id]);
    const deadline = Date.now() + 15_000;
    while (!(await docker(["logs", id])).includes("ready")) {
      if (Date.now() > deadline) {
        throw Error("The provider gateway did not start");
      }
      await Bun.sleep(100);
    }
    const ip = await docker([
      "inspect",
      "--format",
      `{{(index .NetworkSettings.Networks "${name}").IPAddress}}`,
      id,
    ]);
    if (!/^\d+(\.\d+){3}$/.test(ip)) {
      throw Error("The provider gateway has no address");
    }
    return { name, hosts: route.hosts.map((h) => `--add-host=${h}:${ip}`), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/** An agent in its own container, with nothing to reach but its provider. */
async function openAgent(from: string, limits: BuildSpec["limits"], route: Route, cwd: string) {
  const network = await openNetwork(from, route);
  let id: string;
  try {
    id = await docker([
      "run",
      "-d",
      ...confined(limits, network.name),
      ...network.hosts,
      // The container ends by itself if the runner is killed.
      ...owned(from, "sleep", String(limits.timeoutSeconds + 300)),
    ]);
  } catch (error) {
    await network.dispose();
    throw error;
  }
  const exec = (script: string, options?: Options) =>
    attempt(["exec", ...(options?.input ? ["-i"] : []), id, "sh", "-euc", script], options);
  return {
    id,
    exec,
    async load(home: string) {
      const { exitCode } = await exec(`tar -xf - -C ${sessionHome}`, { input: pack(home, 1000) });
      if (exitCode !== 0) {
        throw Error("Could not prepare the builder's home");
      }
    },
    command(env: Record<string, string>, command: Array<string>) {
      return [
        "exec",
        "-i",
        `--workdir=${cwd}`,
        ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        id,
        ...command,
      ];
    },
    /** End every builder process and cut the network. Files stay for collection. */
    async stop() {
      await attempt(["network", "disconnect", "-f", network.name, id]);
      await docker(["restart", "--time", "1", id]);
    },
    async text(script: string, maxBytes = 64 * 1_048_576) {
      const result = await exec(script, { maxBytes });
      return result.exitCode === 0 ? result.stdout.toString() : "";
    },
    /** Copy one regular file out. A link could name a host path, so refuse anything else. */
    async file(path: string, to: string) {
      const dir = mkdtempSync(to + ".");
      try {
        const copy = join(dir, "file");
        if (
          (await attempt(["cp", `${id}:${path}`, copy], { seconds: 300 })).exitCode === 0 &&
          lstatSync(copy).isFile()
        ) {
          rmSync(to, { force: true });
          execFileSync("mv", [copy, to]);
          return true;
        }
        return false;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    async dispose() {
      const builder = await removed(container(id));
      return (await network.dispose()) === "removed" ? builder : ("failed" as const);
    },
  };
}
export type Agent = Awaited<ReturnType<typeof openAgent>>;

export async function openBuilder(prepared: Prepared, limits: BuildSpec["limits"], route: Route) {
  const agent = await openAgent(prepared.image, limits, route, repoDir);
  return {
    ...agent,
    /** Diff the tree against the runner's own copy of the starting commit. */
    async patch() {
      const { exitCode, stdout } = await agent.exec(
        `dir=$(mktemp -d); cp -r ${base} "$dir/git"
export HOME="$dir" ${cleanGit} GIT_DIR="$dir/git" GIT_WORK_TREE=${repoDir}
git config core.bare false; git config core.hooksPath /dev/null; cd ${repoDir}
git read-tree HEAD; git add -A 2>/dev/null
git diff --cached --no-renames --numstat HEAD | awk '{f++; a+=$1; r+=$2} END {print f+0, a+0, r+0}'
git diff --cached --no-renames --binary --full-index --no-color --no-ext-diff --no-textconv HEAD`,
        { seconds: 300, maxBytes: patchLimit },
      );
      if (stdout.length >= patchLimit) {
        return { status: "unavailable" as const, reason: "too_large" as const };
      }
      const end = stdout.indexOf("\n");
      const counts = /^(\d+) (\d+) (\d+)$/.exec(stdout.toString("latin1", 0, Math.max(0, end)));
      if (exitCode !== 0 || !counts) {
        return { status: "unavailable" as const, reason: "capture_failed" as const };
      }
      const [files, added, removed] = counts.slice(1).map(Number);
      return files
        ? { status: "saved" as const, body: stdout.subarray(end + 1), files, added, removed }
        : { status: "no_change" as const };
    },
  };
}
export type Builder = Awaited<ReturnType<typeof openBuilder>>;

/**
 * Apply a patch to a fresh copy, then give each command its own container of the result.
 * The files behind the commands belong to root, so nothing under test can change them.
 */
export async function openChecks(
  prepared: Prepared,
  limits: BuildSpec["limits"],
  files: { from: string; at: "/checks" | "/reproduction" },
  patch: Uint8Array<ArrayBuffer> | null,
) {
  const id = await docker([
    "run",
    "-d",
    ...confined(limits, "none"),
    ...owned(prepared.image, "sleep", "3600"),
  ]);
  let checked: string;
  try {
    if (patch) {
      const { exitCode, stderr } = await attempt(
        [
          "exec",
          "-i",
          `--workdir=${repoDir}`,
          id,
          "sh",
          "-c",
          `HOME=/tmp ${cleanGit} git apply --binary --whitespace=nowarn -`,
        ],
        { input: new Blob([patch]), seconds: 300 },
      );
      if (exitCode !== 0) {
        return { invalid: redact(stderr).slice(-2000), dispose: () => removed(container(id)) };
      }
    }
    await docker(
      [
        "exec",
        "-i",
        "-u",
        "0:0",
        id,
        "sh",
        "-euc",
        `mkdir ${files.at}; tar -xf - -C ${files.at}; chmod -R a+rX,go-w ${files.at}`,
      ],
      { input: pack(files.from, 0) },
    );
    checked = await docker(["commit", "--change", `LABEL ${label}=${ownerMarker()}`, id], {
      seconds: 600,
    });
  } catch (error) {
    await removed(container(id));
    throw error;
  }
  await removed(container(id));
  const targets = [image(checked)];
  return {
    invalid: undefined,
    async create(command: string) {
      const check = await docker([
        "create",
        ...confined(limits, "none"),
        `--workdir=${files.at}`,
        "-e",
        `EVAL_REPO=${repoDir}`,
        "-e",
        "EVAL_REPORT=/tmp/office-evals-report.xml",
        ...owned(checked, "sh", "-c", command),
      ]);
      targets.unshift(container(check));
      return {
        id: check,
        /** Read the report from a stopped container without extracting anything. */
        async report() {
          const { stdout, exitCode } = await attempt(
            ["cp", `${check}:/tmp/office-evals-report.xml`, "-"],
            { maxBytes: 8 * 1_048_576 },
          );
          const size = Number.parseInt(stdout.toString("latin1", 124, 136), 8);
          return exitCode === 0 && stdout[156] === 0x30 && stdout.length >= 512 + size
            ? stdout.toString("utf8", 512, 512 + size)
            : null;
        },
        /**
         * What became of the container itself. Docker's client also exits with 1 when it can't
         * start one or loses the connection, which looks like an ordinary failure of the command.
         */
        async ending() {
          const state = await docker([
            "inspect",
            "--format",
            "{{.State.StartedAt}} {{.State.FinishedAt}} {{.State.Status}} {{.State.ExitCode}}",
            check,
          ]);
          const [started, finished, status, code] = state.split(" ");
          const [from, to] = [started, finished].map((t) => Date.parse(t));
          return {
            // Docker writes the year 1 for a time that never came.
            started: from > 0,
            exitCode: from > 0 && status === "exited" ? Number(code) : null,
            /** Without Docker's own overhead. */
            ranMs: from > 0 && to > from ? to - from : null,
          };
        },
        stop: () => removed(container(check)),
      };
    },
    dispose: () => removed(...targets),
  };
}

type Checks = Extract<Awaited<ReturnType<typeof openChecks>>, { invalid: undefined }>;
export type CheckBox = Awaited<ReturnType<Checks["create"]>>;

export type Checkout = { label: string; patch: Uint8Array<ArrayBuffer> | null };
// Build real, identical repositories at their final paths. Renaming lower-layer
// directories on overlayfs can copy every dependency into the writable layer.
async function layout(run: ReturnType<typeof commands>, labels: Array<string>) {
  await run(0, `cp -al ${repoDir} /work/source; rm -rf /work/source/.git ${repoDir}`);
  for (const name of ["start", ...labels]) {
    await run(
      0,
      `cp -al /work/source /work/${name}; cp -al ${base} /work/${name}/.git
export HOME=/tmp ${cleanGit} GIT_DIR=/work/${name}/.git GIT_WORK_TREE=/work/${name}; cd /work/${name}
git config core.bare false; git read-tree HEAD; git checkout-index -a -f; git add -A`,
    );
  }
  await run(
    0,
    `rm -rf /work/source; chmod -R a+rX /work
find /work -type f -links +1 -exec chown 0:0 {} + -exec chmod go-w {} +
find /work -type f -links 1 -exec chown 1000:1000 {} +
find /work -type d -exec chown 1000:1000 {} +`,
  );
}

const reviewRepository = (repo: string) => `office-evals-review-${sha256(repo).slice(0, 16)}`;

// Docker lists newest first. Only remove our tags, never a parent or another repository.
async function reviewTags(repo: string) {
  const repository = reviewRepository(repo);
  const tags = await docker([
    "image",
    "ls",
    repository,
    "--filter",
    `label=${label}=cache`,
    "--format",
    "{{.Tag}}",
  ]);
  return tags
    .split("\n")
    .filter((t) => /^[a-f0-9]{64}-[a-f0-9-]{36}$/.test(t))
    .map((t) => `${repository}:${t}`);
}

export async function trimReviewCache(repo: string, keep: number) {
  for (const tag of (await reviewTags(repo)).slice(keep)) {
    await attempt(["image", "rm", "--no-prune", tag]);
  }
}

// Bump for any change to the source, dependency or checkout preparation above.
const layoutVersion = 1;
export async function reviewTemplate(
  repo: string,
  commit: string,
  build: BuildSpec,
  archive: string | undefined,
  checkouts: ReadonlyArray<Checkout>,
) {
  const labels = checkouts.map((c) => c.label).sort();
  if (
    !labels.length ||
    labels.length > maxBuilds ||
    labels.some((name, i) => name !== "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i])
  ) {
    throw Error("Expected consecutive build letters");
  }
  const tree = sourceTree(repo, commit);
  const key = sha256(
    JSON.stringify([layoutVersion, build.image, commit, tree, build.dependencies?.sha256, labels]),
  );
  const prefix = `${reviewRepository(repo)}:${key}`;
  const hit = (await reviewTags(repo)).find((tag) => tag.startsWith(prefix));
  if (hit) {
    const info = await docker([
      "image",
      "inspect",
      "--format",
      '{{.Id}} {{index .Config.Labels "office-evals.layout"}} {{index .Config.Labels "office-evals.owner"}} {{len .RootFS.Layers}}',
      hit,
    ]);
    const [image, layout, owner, layers] = info.split(" ");
    // A child image inherits labels even if someone committed a modified container.
    const baseLayers = await docker([
      "image",
      "inspect",
      "--format",
      "{{len .RootFS.Layers}}",
      build.image,
    ]);
    if (layout !== hit || owner !== "cache" || Number(layers) !== Number(baseLayers) + 1) {
      throw Error("Unexpected review cache image");
    }
    return { image, versions: await imageVersions(build.image) };
  }
  // Concurrent misses must not overwrite each other's tags and leave dangling images.
  const tag = `${prefix}-${crypto.randomUUID()}`;
  const ready = await stage(repo, tree, build, archive, { labels, tag });
  await trimReviewCache(repo, 2);
  return ready;
}

/** Materialize the same inputs twice. Only one container ever runs the judge. */
export async function prepareReview(
  prepared: { image: string },
  checkouts: ReadonlyArray<Checkout>,
  files: Readonly<Record<string, string>>,
  limits: BuildSpec["limits"],
) {
  const apply = async (id: string) => {
    const run = commands(id);
    for (const { label, patch } of checkouts) {
      if (!/^[A-Z]$/.test(label)) {
        throw Error("Invalid build letter");
      }
      if (patch) {
        await run(
          1000,
          `cd /work/${label}; export HOME=/tmp ${cleanGit}
git apply --binary --whitespace=nowarn -; git add -A -N`,
          new Blob([patch]),
        );
      }
    }
    for (const [name, body] of Object.entries(files)) {
      await run(0, `cat > '/evals/${name}'; chmod 644 '/evals/${name}'`, new Blob([body]));
    }
  };
  const proof = await docker([
    "run",
    "-d",
    ...confined(limits, "none"),
    ...owned(prepared.image, "sleep", String(limits.timeoutSeconds + 600)),
  ]);
  const dispose = () => removed(container(proof));
  try {
    await apply(proof);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    async open(route: Route) {
      const agent = await openAgent(prepared.image, limits, route, reviewDir);
      try {
        await apply(agent.id);
        return agent;
      } catch (error) {
        await agent.dispose();
        throw error;
      }
    },
    read: (paths: ReadonlyArray<string>) => readPristine(proof, paths),
    dispose,
  };
}

async function readPristine(id: string, paths: ReadonlyArray<string>) {
  const script = `const out = {};
for (const path of await Bun.stdin.json()) {
  try { const f = Bun.file("/work/" + path); if (f.size < 5e6) out[path] = await f.text(); } catch {}
}
console.log(JSON.stringify(out));`;
  const output = await docker(
    ["exec", "-i", id, "bun", "--no-install", "--no-env-file", "-e", script],
    { input: new Blob([JSON.stringify(paths)]) },
  );
  return new Map(Object.entries(object(JSON.parse(output))).map(([k, v]) => [k, String(v)]));
}
