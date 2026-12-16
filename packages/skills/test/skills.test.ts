import { workspaceSource } from "../../../test/support/package-source.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { BunServices } from "@effect/platform-bun/BunServices";
import { Effect, Schema } from "effect";
import { PackageError } from "@office/core/sdk";
import type { CommandInputs, Entries, Host, SyncInputs } from "@office/core/sdk";
import { readEntries } from "../../../src/gather.ts";
import { capturingLog, run } from "../../../test/support/effect.ts";
import { registryProblem } from "../../../test/support/registries.fixture.ts";
import { checkoutFolder, ensureCheckout, resolveTrack } from "../git.ts";
import { skills } from "../handles.ts";
import { receiptFile } from "../links.ts";
import definition from "../office.ts";
import { settingsSchema } from "../settings.ts";
import type { SkillSettings } from "../settings.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

/** The settings as the package gets them, defaults applied. */
type Given = SkillSettings;

let root: string;
let office: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-skills-"));
  office = join(root, "office");
  mkdirSync(office);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text = "---\nname: x\ndescription: d\n---\n") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(args: Array<string>, cwd: string) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository at `root/<name>` with `files` committed on main, tagged `tag` when given; returns the commit. */
function commit(name: string, files: Record<string, string | null>, tag?: string): string {
  const repo = join(root, name);

  if (!existsSync(repo)) {
    mkdirSync(repo);
    git(["init", "-q", "-b", "main"], repo);
  }

  for (const [file, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(repo, file), { recursive: true });
    } else {
      write(join(repo, file), text);
    }
  }

  git(["add", "-A"], repo);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "c", "--allow-empty"], repo);

  if (tag) {
    git(["tag", tag], repo);
  }

  return git(["rev-parse", "HEAD"], repo);
}

type Offered = { owner: string; root: string; directory: string };

/** Entries holding the skill offers `offered`, whatever else is asked for. */
function entriesOf(offered: Array<Offered> = []): Entries {
  const rows = offered.map(({ owner, root: at, directory }) => ({ id: skills.id, value: { directory }, owner, namespace: owner, settings: {}, source: workspaceSource(at), folder: at, root: at }));

  return registry => readEntries(rows, registry);
}

const office_ = () => ({ dir: office, name: "test", mode: "host" as const, launcher: "office" });

type ExclusionChange = { add?: ReadonlyArray<string>; remove?: ReadonlyArray<string> };

/** Every immediate exclusion change asked for, in order. */
let updates: Array<ExclusionChange>;

beforeEach(() => {
  updates = [];
});

const updateExcluded = (change: ExclusionChange) => Effect.sync(() => {
  updates.push(change);

  return (change.remove ?? []).map(path => `stopped excluding /${path}`);
});

function syncInputs(settings: Given, offered: Array<Offered> = []) {
  const excluded: Array<string> = [];
  const inputs: SyncInputs<Given> = { office: office_(), machineData: join(office, "state/data/skills"), entries: entriesOf(offered), settings, exclude: paths => Effect.sync(() => void excluded.push(...paths)), updateExcluded };

  return { inputs, excluded };
}

function command(name: string, settings: Given, offered: Array<Offered> = []) {
  const found = definition.commands?.[name];

  if (found === undefined) {
    throw new Error(`no command ${name}`);
  }
  const inputs: CommandInputs<Given> = { office: office_(), machineData: join(office, "state/data/skills"), entries: entriesOf(offered), settings, args: [], updateExcluded };

  return { found, inputs };
}

/** Runs `skills update` with `inputs`. */
function update({ found, inputs }: ReturnType<typeof command>) {
  if (!found.run) {
    throw new Error("skills update runs with the terminal");
  }

  return found.run(inputs);
}

async function list(settings: Given, offered: Array<Offered> = []) {
  const err = spyOn(console, "error").mockImplementation(() => undefined);

  try {
    const { found, inputs } = command("skills list", settings, offered);

    if (!found.result) {
      throw new Error("skills list returns its text");
    }

    return { out: await run(found.result(inputs)), err: err.mock.calls.map(call => String(call[0])) };
  } finally {
    err.mockRestore();
  }
}

function syncEffect(settings: Given, offered: Array<Offered> = []) {
  const { inputs } = syncInputs(settings, offered);

  if (!definition.sync) {
    throw new Error("skills has a sync");
  }

  return definition.sync(inputs);
}

async function sync(settings: Given, offered: Array<Offered> = []) {
  const { inputs, excluded } = syncInputs(settings, offered);

  return { lines: (await run(definition.sync?.(inputs) ?? Effect.succeed([]))) ?? [], excluded };
}

const host: Host = { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } };

function check(settings: Given) {
  return run(definition.check?.({ ...syncInputs(settings).inputs, host, machine: fakeMachine() }) ?? Effect.succeed([]));
}

/** Expects `effect` to fail with a `PackageError` whose message contains `message`. */
async function failsWith(effect: Effect.Effect<unknown, { readonly message: string }, BunServices>, message: string): Promise<void> {
  const failure = await run(Effect.flip(effect));

  expect(failure).toBeInstanceOf(PackageError);
  expect(failure.message).toContain(message);
}

const link = (id: string) => join(office, ".agents/skills", id);

test("skills.add takes a package-relative skill directory or an office-relative folder of skills, normalized", async () => {
  expect(registryProblem(skills, { directory: "skills/review" })).toBe("");
  expect(registryProblem(skills, { directory: "../review" })).toContain("directory: Expected a string matching");
  expect(registryProblem(skills, { directory: "skills/Review" })).toContain("directory: Expected a string matching");
  expect(registryProblem(skills, { directory: "skills/review", name: "x" })).toContain("name is not declared");
  expect(registryProblem(skills, { folder: ".office/data/demo/./skills/" })).toBe("");
  expect(Schema.decodeUnknownSync(skills.schema)({ folder: ".office/data/demo/./skills/" })).toEqual({ folder: ".office/data/demo/skills" });
  expect(registryProblem(skills, { folder: "/outside" })).toContain("folder: Expected a string matching");
  expect(registryProblem(skills, { folder: "x\n/../../outside" })).toContain("folder: Expected a string matching");
  expect(registryProblem(skills, { folder: "x\u2028/../../outside" })).toContain("folder: Expected a string matching");
  expect(registryProblem(skills, { directory: "skills/review", folder: "skills" })).toBe("package demo: skills: directory or folder: give exactly one");
  expect(registryProblem(skills, {})).toBe("package demo: skills: directory or folder: give exactly one");

  // The add is an Effect: the entry is added when it runs.
  const added: Array<unknown> = [];
  const adding = skills.add({ add: (_handle, value) => Effect.sync(() => void added.push(value)) }, { directory: "skills/review" });

  expect(added).toEqual([]);
  await run(adding);
  expect(added).toEqual([{ directory: "skills/review" }]);
});

const decode = Schema.decodeUnknownSync(settingsSchema, { onExcessProperty: "error" });

test("strict source choices and tracked IDs are validated without any lock", () => {
  const main = tracked("review", "main");
  const fixed = { repo: main.repo, ref: "a".repeat(40), skills: main.skills };

  expect(decode({})).toEqual({ sources: [], enabled: [] });
  expect(decode({ sources: [fixed, main, { folder: "skills" }] })).toEqual({ sources: [fixed, main, { folder: "skills" }], enabled: [] });
  expect(() => decode({ sources: [main, { ...main, track: "stable" }] })).toThrow("duplicate tracked skill source ID review");
  for (const source of [{ ...fixed, ref: "abc" }, { ...fixed, track: "main" }, { ...main, ref: fixed.ref }, { ...main, repo: "https://user:secret@example.invalid/repo" }, { folder: "../out" }, { folder: "skills", repo: "r" }]) {
    expect(() => decode({ sources: [source] })).toThrow();
  }
  expect(() => decode({ enabled: ["a", "a"] })).toThrow();
});

test("list gives every offer's ID, source and status, sorted, from packages, a folder and a Git source, without fetching or writing", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "skills/notes.md"), "not a skill folder\n");
  write(join(office, "skills/Bad Name/SKILL.md"));
  write(join(office, "skills/no-skill/README.md"), "no SKILL.md\n");
  write(join(office, "packages/tools/skills/zeta/SKILL.md"));

  const settings: Given = {
    sources: [{ folder: "skills" }, { repo: join(root, "absent"), ref: "a".repeat(40), skills: [{ name: "review", path: "engineering/review" }] }],
    enabled: ["alpha", "review"],
  };

  const { out, err } = await list(settings, [{ owner: "tools", root: join(office, "packages/tools"), directory: "skills/zeta" }]);

  const source = `${join(root, "absent")} at aaaaaaaaaaaa`;

  expect(out).toBe([`alpha   ${"folder skills".padEnd(source.length)}  enabled`, `review  ${source}  enabled`, `zeta    ${"package tools".padEnd(source.length)}  available`].join("\n"));
  expect(err).toEqual(["skills/Bad Name isn't offered: a skill ID is lowercase letters and digits, joined by single dashes", `${join(root, "absent")} at aaaaaaaaaaaa isn't fetched yet; office sync fetches it`]);
  expect(existsSync(join(office, ".office"))).toBe(false);
  expect(existsSync(join(office, ".agents"))).toBe(false);
});

test("list shows a conflicting ID on each of its rows, an enabled ID nobody offers, and nothing without sources", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "packages/tools/skills/alpha/SKILL.md"));
  const offered = [{ owner: "tools", root: join(office, "packages/tools"), directory: "skills/alpha" }];

  expect((await list({ sources: [{ folder: "skills" }], enabled: ["alpha", "ghost"] }, offered)).out).toBe([
    "alpha  folder skills  enabled, conflicting",
    "alpha  package tools  enabled, conflicting",
    "ghost  -              enabled, offered by no source",
  ].join("\n"));
  // No source is scanned unless named, so a skills/ folder alone offers nothing.
  expect((await list({ sources: [], enabled: [] })).out).toBe("");
});

test("sync links only enabled skills as whole folders, records them, excludes them, and a second sync changes nothing", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "skills/alpha/references/notes.md"), "support\n");
  write(join(office, "skills/beta/SKILL.md"));
  const settings = { sources: [{ folder: "skills" }], enabled: ["alpha"] };

  const first = await sync(settings);

  expect(first.lines).toEqual(["linked .agents/skills/alpha (folder skills)"]);
  expect(first.excluded).toEqual([".agents/skills/alpha"]);
  expect(readlinkSync(link("alpha"))).toBe("../../skills/alpha");
  expect(readFileSync(join(link("alpha"), "references/notes.md"), "utf8")).toBe("support\n");
  expect(existsSync(link("beta"))).toBe(false);
  expect(JSON.parse(readFileSync(join(office, receiptFile), "utf8"))).toEqual({ links: { ".agents/skills/alpha": "../../skills/alpha" } });

  expect(await sync(settings)).toEqual({ lines: [], excluded: [".agents/skills/alpha"] });
  expect(await check(settings)).toEqual([]);
});

test("disabling a skill removes only its link; a manual skill, a replaced link and the source stay", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "skills/beta/SKILL.md"));
  write(join(office, ".agents/skills/manual/SKILL.md"));
  await sync({ sources: [{ folder: "skills" }], enabled: ["alpha", "beta"] });
  // The owner points beta elsewhere: it is theirs now.
  rmSync(link("beta"));
  symlinkSync("../../skills/alpha", link("beta"));

  const { lines, excluded } = await sync({ sources: [{ folder: "skills" }], enabled: [] });

  expect(lines).toEqual(["stopped excluding /.agents/skills/beta", "unlinked .agents/skills/alpha", "stopped managing .agents/skills/beta: it changed since this package linked it, so it is the owner's"]);
  expect(excluded).toEqual([]);
  expect(existsSync(link("alpha"))).toBe(false);
  expect(readlinkSync(link("beta"))).toBe("../../skills/alpha");
  expect(existsSync(join(office, "skills/alpha/SKILL.md"))).toBe(true);
  expect(existsSync(join(office, ".agents/skills/manual/SKILL.md"))).toBe(true);
  expect(JSON.parse(readFileSync(join(office, receiptFile), "utf8"))).toEqual({ links: {} });
});

test("an occupied destination, a dangling owner link, a lost receipt, a conflict or a missing offer stops sync before any link changes", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "skills/beta/SKILL.md"));
  write(join(office, "skills/gamma/SKILL.md"));
  write(join(office, ".agents/skills/beta/SKILL.md"), "the owner's\n");
  mkdirSync(join(office, ".agents/skills"), { recursive: true });
  symlinkSync("../../nowhere", link("gamma"));
  await failsWith(syncEffect({ sources: [{ folder: "skills" }], enabled: ["alpha", "beta", "gamma"] }), "no skill delivery changed: .agents/skills/beta is already there and isn't a delivery this package recorded; move it aside or disable that skill; .agents/skills/gamma is already there");
  expect(existsSync(link("alpha"))).toBe(false);
  await failsWith(syncEffect({ sources: [{ folder: "skills" }], enabled: ["alpha", "ghost"] }), "skill ghost is enabled, but no source offers it");
  write(join(office, "packages/tools/skills/alpha/SKILL.md"));
  await failsWith(syncEffect({ sources: [{ folder: "skills" }], enabled: ["alpha"] }, [{ owner: "tools", root: join(office, "packages/tools"), directory: "skills/alpha" }]), "skill alpha is offered by more than one source: package tools and folder skills");
  expect(existsSync(link("alpha"))).toBe(false);
  expect(readlinkSync(link("gamma"))).toBe("../../nowhere");

  // Linked, then the receipt is lost: the link is reported as occupied, never taken over.
  await sync({ sources: [{ folder: "skills" }], enabled: ["alpha"] });
  rmSync(join(office, receiptFile));
  await failsWith(syncEffect({ sources: [{ folder: "skills" }], enabled: ["alpha"] }), ".agents/skills/alpha is already there and isn't a delivery this package recorded");
  const problems = await check({ sources: [{ folder: "skills" }], enabled: ["alpha"] });

  expect(problems).toEqual([{ level: "failed", message: ".agents/skills/alpha is already there and isn't a delivery this package recorded; move it aside or disable that skill" }]);
});

test("a Git source is fetched once at its pinned commit and then used offline; its folders share that checkout", async () => {
  const first = commit("repo", { "engineering/review/SKILL.md": "review one\n", "engineering/review/notes.md": "one\n", "other/lint/SKILL.md": "lint\n" });
  const repo = join(root, "repo");
  const settings = { sources: [{ repo, ref: first, skills: [{ name: "review", path: "engineering/review" }, { name: "lint", path: "other/lint" }] }], enabled: ["review", "lint"] };

  expect((await sync(settings)).lines).toEqual([
    `fetched ${repo} at ${first.slice(0, 12)}`,
    `copied skill .agents/skills/review (${repo} at ${first.slice(0, 12)})`,
    `copied skill .agents/skills/lint (${repo} at ${first.slice(0, 12)})`,
  ]);
  expect(lstatSync(link("review")).isDirectory()).toBe(true);
  expect(readFileSync(join(link("review"), "notes.md"), "utf8")).toBe("one\n");

  // Upstream moves and then disappears: plain sync keeps the pin and needs no remote.
  commit("repo", { "engineering/review/notes.md": "two\n" });
  rmSync(repo, { recursive: true });
  expect((await sync(settings)).lines).toEqual([]);
  expect(readFileSync(join(link("review"), "notes.md"), "utf8")).toBe("one\n");
  await failsWith(ensureCheckout(office, repo, "b".repeat(40)), `could not fetch bbbbbbbbbbbb from ${repo}`);
  expect(existsSync(join(office, checkoutFolder(repo, "b".repeat(40))))).toBe(false);
});

test("a track resolves to a branch's commit or the highest stable tag matching its pattern", async () => {
  commit("repo", {}, "v2.9.0");
  const tenth = commit("repo", {}, "v2.10.0");

  commit("repo", {}, "v2.11.0-rc.1");
  commit("repo", {}, "v3.0.0");
  const head = commit("repo", {});
  const repo = join(root, "repo");

  expect(await run(resolveTrack(repo, "v2.*"))).toEqual({ commit: tenth, via: "tag v2.10.0" });
  expect(await run(resolveTrack(repo, "main"))).toEqual({ commit: head, via: "branch main" });
  await failsWith(resolveTrack(repo, "missing"), `${repo} has no branch missing`);
  await failsWith(resolveTrack(repo, "v9.*"), "no stable SemVer tag");
});

test("ties between equally versioned tags use lexical order, as package updates do", async () => {
  commit("repo", {}, "a-1.2.3");
  const preferred = commit("repo", {}, "Z-1.2.3");

  expect(await run(resolveTrack(join(root, "repo"), "*-1.*"))).toEqual({ commit: preferred, via: "tag Z-1.2.3" });
});

const lock = () => join(office, "skills.lock");
const readLock = () => readFileSync(lock(), "utf8");
const tracked = (id: string, track: string, name = id) => ({ id, repo: join(root, "repo"), track, skills: [{ name, path: name }] });
const resolve = (settings: Given, lines: Array<string> = []) => capturingLog(update(command("skills update", settings)), lines);

function up(settings: Given) {
  if (!definition.up) {
    throw new Error("skills has an up");
  }

  return definition.up({ ...syncInputs(settings).inputs, host, machine: fakeMachine() });
}

test("seed without delivery, then restore the same repository's branch and tag by ID after reordering in a cold office", async () => {
  const one = commit("repo", { "review/SKILL.md": "one", "lint/SKILL.md": "stable" }, "v1.0.0");
  const two = commit("repo", { "review/SKILL.md": "two", "lint/SKILL.md": "unstable" });
  const main = { ...tracked("handbook", "main", "review"), repo: "../repo" };
  const stable = { ...tracked("release", "v1.*", "lint"), repo: "../repo" };
  const settings = { sources: [main, stable], enabled: ["review", "lint"] };
  const owner = join(office, "office.ts");
  const text = `// Keep my comments\nconst sources = ${JSON.stringify(settings.sources)}\n`;

  write(owner, text);
  expect((await list(settings)).out).toContain("handbook: unresolved");
  await failsWith(syncEffect(settings), "office skills update");
  await failsWith(up(settings), "office skills update");
  expect(await check(settings)).toEqual([{ level: "failed", message: "skills.lock has no matching pin for handbook, release; run office skills update" }]);
  expect(existsSync(lock())).toBe(false);

  const lines: Array<string> = [];

  await run(resolve(settings, lines));
  expect(lines.join("\n")).toContain(`${one} (tag v1.0.0)`);
  expect(readFileSync(owner, "utf8")).toBe(text);
  expect(existsSync(join(office, ".agents"))).toBe(false);
  expect(updates).toEqual([]);
  const seeded = readLock();

  expect(JSON.parse(seeded)).toEqual({
    handbook: { repo: main.repo, track: "main", commit: two },
    release: { repo: stable.repo, track: "v1.*", commit: one },
  });
  await failsWith(up(settings), "run office sync");
  await sync(settings);
  const three = commit("repo", { "review/SKILL.md": "three" }, "v1.1.0");

  office = join(root, "fresh");
  write(lock(), seeded);
  const reordered = { ...settings, sources: [stable, main] };

  await sync(reordered);
  expect(readFileSync(join(link("review"), "SKILL.md"), "utf8")).toBe("two");
  expect(readFileSync(join(link("lint"), "SKILL.md"), "utf8")).toBe("stable");
  expect(readLock()).toBe(seeded);
  expect(await check(reordered)).toEqual([]);
  await run(up(reordered));

  await run(resolve(reordered, lines));
  expect(lines.join("\n")).toContain(`${two.slice(0, 12)} → ${three}`);
  await failsWith(up(reordered), "run office sync");
  expect(readFileSync(join(link("review"), "SKILL.md"), "utf8")).toBe("two");
  await sync(reordered);
  expect(readFileSync(join(link("review"), "SKILL.md"), "utf8")).toBe("three");
});

test("each validated source advances independently; a missing disabled skill preserves its pin and orphans until every resolution succeeds", async () => {
  const first = commit("repo", { "review/SKILL.md": "old", "lint/SKILL.md": "old", "gone/SKILL.md": "old" });
  const main = tracked("review", "main");
  const lint = tracked("lint", "main");
  const settings = { sources: [main, lint], enabled: ["review"] };

  await run(resolve({ ...settings, sources: [...settings.sources, tracked("gone", "main")] }));
  await sync(settings);
  const second = commit("repo", { "review/SKILL.md": "new", lint: null });

  await failsWith(resolve(settings), "lint has no SKILL.md file at that commit");
  const old = { repo: main.repo, track: "main", commit: first };

  expect(JSON.parse(readLock())).toEqual({ review: { ...old, commit: second }, lint: old, gone: old });
  expect(readFileSync(join(link("review"), "SKILL.md"), "utf8")).toBe("old");

  const changed = { ...settings, sources: [main, { ...lint, track: "stable" }] };

  await failsWith(syncEffect(changed), "no matching pin for lint");
  await failsWith(syncEffect({ ...settings, sources: [{ ...main, repo: "other" }] }), "no matching pin for review");
  await failsWith(resolve(changed), "has no branch stable");
  git(["branch", "stable", first], main.repo);
  await run(resolve(changed));
  expect(JSON.parse(readLock())).toEqual({ review: { ...old, commit: second }, lint: { ...old, track: "stable" } });
  await run(resolve({ sources: [], enabled: [] }));
  expect(JSON.parse(readLock())).toEqual({});
});

test("even at an unchanged commit, update verifies every requested folder can be copied", async () => {
  const source = tracked("review", "main");
  const settings = { sources: [source], enabled: [] };

  commit("repo", { "review/SKILL.md": "one", "extra/SKILL.md": "extra" });
  symlinkSync("SKILL.md", join(source.repo, "extra/linked"));
  commit("repo", {});
  await run(resolve(settings));
  const before = readLock();

  await failsWith(resolve({ ...settings, sources: [{ ...source, skills: [...source.skills, { name: "extra", path: "extra" }] }] }), "symbolic link");
  expect(readLock()).toBe(before);
});

test("a malformed lock or a lock symlink never becomes a new seed", async () => {
  const settings = { sources: [tracked("review", "main")], enabled: [] };

  write(lock(), JSON.stringify({ review: { repo: "r", track: "main", commit: "abc" } }));
  await failsWith(syncEffect(settings), "invalid skills.lock");
  await failsWith(resolve(settings), "invalid skills.lock");
  rmSync(lock());
  write(join(office, "office.ts"), "{}");
  symlinkSync("office.ts", lock());
  await failsWith(resolve(settings), "skills.lock must be a regular file");
});

const enablingFolderSkill = (id: string) => ({ sources: [{ folder: "skills" }], enabled: [id] });

test("an offer's SKILL.md must be a regular file inside its folder, and the folder inside its source, followed through links", async () => {
  write(join(root, "outside/escape/SKILL.md"));
  write(join(root, "outside/marker.md"));
  mkdirSync(join(office, "skills/folder/SKILL.md"), { recursive: true });
  mkdirSync(join(office, "skills/pointed"), { recursive: true });
  symlinkSync(join(root, "outside/marker.md"), join(office, "skills/pointed/SKILL.md"));
  symlinkSync(join(root, "outside/escape"), join(office, "skills/escape"));
  write(join(office, "skills/inner/SKILL.md"));

  await failsWith(syncEffect(enablingFolderSkill("folder")), "skill folder from folder skills: skills/folder has no SKILL.md file");
  await failsWith(syncEffect(enablingFolderSkill("pointed")), "skill pointed from folder skills: skills/pointed leads outside its source");
  await failsWith(syncEffect(enablingFolderSkill("escape")), "skill escape from folder skills: skills/escape leads outside its source");
  expect(existsSync(join(office, ".agents"))).toBe(false);
  expect((await sync(enablingFolderSkill("inner"))).lines).toEqual(["linked .agents/skills/inner (folder skills)"]);
});

test("sync checks every folder a Git source names, enabled or not, before any link changes", async () => {
  const ref = commit("repo", { "review/SKILL.md": "review\n" });
  const repo = join(root, "repo");

  await failsWith(syncEffect({ sources: [{ repo, ref, skills: [{ name: "review", path: "review" }, { name: "lint", path: "lint" }] }], enabled: ["review"] }), `no skill delivery changed: skill lint from ${repo} at ${ref.slice(0, 12)}: lint has no SKILL.md file at that commit`);
  expect(existsSync(link("review"))).toBe(false);
});

test("a refused sync releases the exclusion of each recorded link the owner replaced, with a folder, a file or another link, and of no other", async () => {
  for (const id of ["alpha", "beta", "gamma", "delta"]) {
    write(join(office, `skills/${id}/SKILL.md`));
  }
  const settings = { sources: [{ folder: "skills" }], enabled: ["alpha", "beta", "gamma", "delta"] };

  await sync(settings);
  rmSync(link("alpha"));
  write(join(link("alpha"), "SKILL.md"), "the owner's\n");
  rmSync(link("beta"));
  write(link("beta"), "a file\n");
  rmSync(link("gamma"));
  symlinkSync("../../nowhere", link("gamma"));

  await failsWith(syncEffect(settings), "no skill delivery changed: .agents/skills/alpha is already there");
  expect(updates).toEqual([{ remove: [".agents/skills/alpha", ".agents/skills/beta", ".agents/skills/gamma"] }]);
  expect(readlinkSync(link("delta"))).toBe("../../skills/delta");
  expect(readlinkSync(link("gamma"))).toBe("../../nowhere");
});

test("the receipt accepts only deliveries at .agents/skills/<id>", async () => {
  write(join(office, "skills/alpha/SKILL.md"));
  const settings = { sources: [{ folder: "skills" }], enabled: ["alpha"] };

  for (const links of [{ "../outside": "x" }, { ".agents/skills/alpha/inner": "x" }, { ".agents/skills/Alpha": "x" }, { ".agents/skills/alpha": 1 }]) {
    write(join(office, receiptFile), JSON.stringify({ links }));
    await failsWith(syncEffect(settings), `${receiptFile} isn't a record of skill links and copies in .agents/skills/; move it aside`);
  }

  rmSync(join(office, receiptFile));
  mkdirSync(join(office, receiptFile));
  await failsWith(syncEffect(settings), `${receiptFile} isn't a file; move it aside`);
  expect(existsSync(link("alpha"))).toBe(false);
});

/** A managed link the owner then replaced with a folder of their own, next to one still managed. */
async function replacedByOwner(sources: Given["sources"]) {
  write(join(office, "skills/alpha/SKILL.md"));
  write(join(office, "skills/beta/SKILL.md"));
  await sync({ sources: [{ folder: "skills" }], enabled: ["alpha", "beta"] });
  rmSync(link("alpha"));
  write(join(link("alpha"), "SKILL.md"), "the owner's\n");
  updates = [];

  return { sources: [{ folder: "skills" }, ...sources], enabled: ["alpha", "beta"] };
}

test("a sync whose Git source can't be fetched still releases only the exclusion of a link the owner replaced, then stops", async () => {
  const repo = join(root, "gone");
  const settings = await replacedByOwner([{ repo, ref: "c".repeat(40), skills: [{ name: "review", path: "review" }] }]);

  await failsWith(syncEffect(settings), `could not fetch cccccccccccc from ${repo}; check the repository URL, the commit, the network and this machine's git credentials; stopped excluding /.agents/skills/alpha`);
  expect(updates).toEqual([{ remove: [".agents/skills/alpha"] }]);
  expect(readFileSync(join(link("alpha"), "SKILL.md"), "utf8")).toBe("the owner's\n");
  expect(readlinkSync(link("beta"))).toBe("../../skills/beta");
});

/** Every path under `dir` with its kind, size and modification time. */
function tree(dir: string): Array<string> {
  return execFileSync("find", [dir, "-printf", "%y %p %s %T@\n"], { encoding: "utf8" }).split("\n").sort();
}

test("check reports a cached checkout at the wrong commit, even with the same folders, without fetching or writing", async () => {
  const first = commit("repo", { "review/SKILL.md": "one\n" });
  const second = commit("repo", { "review/SKILL.md": "two\n" });
  const repo = join(root, "repo");
  const settings = { sources: [{ repo, ref: first, skills: [{ name: "review", path: "review" }] }], enabled: ["review"] };

  await sync(settings);
  await run(ensureCheckout(office, repo, second));
  rmSync(join(office, checkoutFolder(repo, first)), { recursive: true });
  execFileSync("mv", [join(office, checkoutFolder(repo, second)), join(office, checkoutFolder(repo, first))]);
  rmSync(repo, { recursive: true });
  const before = tree(office);

  expect(await check(settings)).toContainEqual({ level: "failed", message: `${checkoutFolder(repo, first)} isn't a checkout of ${first.slice(0, 12)}; remove it and sync again` });
  expect(tree(office)).toEqual(before);
});
