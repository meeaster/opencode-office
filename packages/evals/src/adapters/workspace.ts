import { temporaryRoot } from "./lifecycle.ts";
import { parseCase } from "../core/parse.ts";
import { evidence } from "./redaction.ts";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Case, Id } from "../core/types.ts";
function git(cwd: string, ...args: Array<string>) {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 128 * 1024 * 1024 },
  );
}
function packet(root: string, from: string) {
  const file = realpathSync(join(root, from));
  if (!file.startsWith(realpathSync(root) + sep)) {
    throw Error(`Packet outside experiment: ${from}`);
  }
  return file;
}
function packetDigest(path: string): string {
  const stat = lstatSync(path);
  if (stat.isFile()) {
    return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
  }
  if (!stat.isDirectory()) {
    throw Error("Expected a regular packet file or directory");
  }
  const tree = readdirSync(path)
    .sort()
    .map((name) => [name, packetDigest(join(path, name))]);
  return new Bun.CryptoHasher("sha256").update("tree:" + JSON.stringify(tree)).digest("hex");
}
// Only new work seals definition prose. Historical corrections and stored
// snapshots must never be rewritten by the credentials of a later reader.
export function sealCase(c: Case): Case {
  const source: unknown =
    c.source === undefined
      ? undefined
      : JSON.parse(
          JSON.stringify(c.source, (_, value: unknown) =>
            typeof value === "string" ? evidence(value) : value,
          ),
        );
  const expect: unknown =
    c.expect &&
    JSON.parse(
      JSON.stringify(c.expect, (key, value: unknown) =>
        typeof value === "string" && ["description", "why", "evidence", "reason"].includes(key)
          ? evidence(value)
          : value,
      ),
    );
  return parseCase({
    ...c,
    source,
    expect,
    prompt: evidence(c.prompt),
    rubric: c.rubric && {
      criteria: c.rubric.criteria.map(evidence),
      notes: c.rubric.notes && evidence(c.rubric.notes),
    },
  });
}
export const checksDigest = (definitionDir: string, c: Pick<Case, "id">) =>
  packetDigest(packet(join(definitionDir, "checks"), c.id));
export function pinCase(office: string, definitionDir: string, c: Case): Case {
  return parseCase({
    ...c,
    packets: c.packets.map((p) => ({
      ...p,
      sha256: packetDigest(packet(join(definitionDir, "packets"), p.from)),
    })),
    build: c.build && {
      ...c.build,
      checksSha256: checksDigest(definitionDir, c),
    },
    workspace: c.workspace.map(({ repo, ref }) => ({
      repo,
      ref: /^[a-f0-9]{40}$/.test(ref)
        ? ref
        : git(
            resolve(office, "repos", repo),
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${ref}^{commit}`,
          ).trim(),
    })),
  });
}
// A separate index keeps the agent's staging area intact for hidden checks.
function snapshot(cwd: string, ref: string) {
  const env = {
    ...process.env,
    GIT_INDEX_FILE: join(cwd, ".git", `eval-${crypto.randomUUID()}`),
  };
  function index(...args: Array<string>) {
    return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  }
  try {
    index("read-tree", ref);
    index("add", "-A");
    return index("write-tree");
  } finally {
    rmSync(env.GIT_INDEX_FILE, { force: true });
  }
}

export function workspace(office: string, definitionDir: string, run: Id, key: string, c: Case) {
  const parent = temporaryRoot("workspace");
  const dir = join(parent, `${run}-${key}`);
  function cleanup() {
    rmSync(parent, { recursive: true, force: true });
  }
  try {
    mkdirSync(dir);
    const repos = c.workspace.map(({ repo, ref }) => {
      const cwd = c.workspace.length === 1 ? dir : join(dir, basename(repo));
      mkdirSync(cwd, { recursive: true });
      // Linked worktrees share refs and objects. Include the target and its parents for single-commit reviews.
      git(cwd, "init", "-q");
      git(
        cwd,
        "fetch",
        "--depth=2",
        "--no-tags",
        "--no-write-fetch-head",
        resolve(office, "repos", repo),
        ref,
      );
      git(cwd, "checkout", "--detach", "-q", ref);
      git(cwd, "reflog", "expire", "--expire=now", "--all");
      return { cwd, ref, repo: basename(repo) };
    });
    for (const p of c.packets) {
      const target = join(dir, p.to);
      let ancestor = dirname(target);
      while (ancestor !== dir) {
        if (existsSync(ancestor) && lstatSync(ancestor).isSymbolicLink()) {
          throw Error(`Symlink in packet target: ${p.to}`);
        }
        ancestor = dirname(ancestor);
      }
      if (existsSync(target)) {
        throw Error(`Packet target exists: ${p.to}`);
      }
      cpSync(packet(join(definitionDir, "packets"), p.from), target, {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: (path) => {
          if (lstatSync(path).isSymbolicLink()) {
            throw Error("Symlink inside packet");
          }
          return true;
        },
      });
      if (packetDigest(target) !== p.sha256) {
        throw Error("Packet changed since planning");
      }
    }
    const bases = repos.map(({ cwd, ref }) => (c.packets.length ? snapshot(cwd, ref) : ref));
    return {
      dir,
      cleanup,
      diff() {
        return repos
          .map(({ cwd, ref, repo }, i) => {
            const patch = git(
              cwd,
              "diff",
              "--binary",
              "--no-ext-diff",
              bases[i],
              snapshot(cwd, ref),
            );
            return patch && repos.length > 1 ? `Repository: ${repo}\n${patch}` : patch;
          })
          .join("");
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
