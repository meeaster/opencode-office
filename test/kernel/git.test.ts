import { changeText, failure } from "../../src/lib/change.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Result } from "effect";
import { excludeAppliedSettings, excludedPath, updateExcluded, excludeEnd, excludeStart, excludePlumbing } from "../../src/exclude-plumbing.ts";
import { summarize, sync as syncChanges } from "../../src/commands/sync.ts";
import { syncLines as sync } from "../support/sync.fixture.ts";
import { git } from "../support/git.ts";
import { prepareAppliedSettings } from "../../src/applied-settings.ts";
import { readReceipts, sha256 } from "../../packages/seeds/store.ts";
import { failureOf, run } from "../support/effect.ts";
import { Effect } from "effect";
import { PlainReporter } from "../../src/report/plain.ts";
import { silentStage } from "../../src/report/reporter.ts";
import { pluginDefinition, seedingDefinition, settingsSchema, writePackage } from "../support/test-package.ts";
import { readAppliedSettings } from "../../sdk/applied-settings.ts";
import { readOffice } from "../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-git-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function pluginSyncReport(names: Array<string>, extra = "") {
  const office = join(dir, "office");
  const upstream = join(dir, "upstream");
  const config = `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nplugins:\n${names.map((name) => `  - { name: ${name}, repo: ${upstream} }\n`).join("")}${extra}`;

  mkdirSync(upstream);
  git(["init", "--quiet", upstream]);
  writeFileSync(join(upstream, "index.js"), "export default {}\n");
  git(["add", "-A"], upstream);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "one"], upstream);
  mkdirSync(office);
  writeFileSync(join(office, "office.yaml"), config);
  git(["init", "--quiet", office]);

  const lines: Array<string> = [];

  // A part that takes 500 ms or more ends with its elapsed time, like " (1s)"; drop it so a slow clone still matches.
  const capture = (line: string) => Effect.sync(() => {
    lines.push(line.replace(/ \((\d+m )?\d+s\)$/, ""));
  });

  const reporter = new PlainReporter("office sync", false, capture, capture);
  const stage = await run(reporter.stage("Repositories and packages", { key: "repos" }));

  return { office, upstream, lines, stage };
}

test("sync reports each clone as a part while it runs, keeps a failure for one that fails, and returns the same lines in office.yaml's order", async () => {
  const { office, lines, stage } = await pluginSyncReport(["a", "b", "c", "d", "e"], `  - { name: missing, repo: ${join(dir, "nowhere")} }\n`);
  const results = await run(syncChanges(await readOffice(office), { stage }));
  const changes = results.map(changeText).filter(line => / plugin \.office\//.test(line));

  expect(changes.slice(0, 5)).toEqual(["a", "b", "c", "d", "e"].map((name) => `cloned plugin .office/plugins/${name}`));
  expect(changes[5]).toStartWith("FAILED plugin .office/plugins/missing: ");

  expect(lines).toContain("repos: cloning and updating 6 sources, up to 8 at a time (4 new clones)");

  for (const name of ["a", "b", "c", "d", "e"]) {
    expect(lines).toContain(`repos: cloning .office/plugins/${name}`);
    expect(lines).toContain(`repos: .office/plugins/${name}: cloned`);
  }

  // Four at once: the fifth starts only after one of the first four has finished.
  const firstCloned = lines.findIndex((line) => / cloned$/.test(line));

  expect(firstCloned).toBeGreaterThan(-1);
  expect(lines.indexOf("repos: cloning .office/plugins/e")).toBeGreaterThan(firstCloned);
  expect(lines.find((line) => line.startsWith("repos: .office/plugins/missing: FAILED: "))).toBeDefined();
});

test("sync updates eight existing plugin checkouts at a time and reports each unchanged checkout as current", async () => {
  const existing = "abcdefghi".split("");
  const { office, upstream, lines, stage } = await pluginSyncReport(existing);
  const clones = join(office, ".office/plugins");

  mkdirSync(clones, { recursive: true });
  git(["clone", "--quiet", upstream, join(clones, "a")]);

  for (const name of existing.slice(1)) {
    cpSync(join(clones, "a"), join(clones, name), { recursive: true });
  }

  expect((await sync(await readOffice(office), { stage })).filter(line => / plugin \.office\//.test(line))).toEqual([]);
  expect(lines.filter(line => line.startsWith("repos: updating ")).slice(0, 8)).toEqual(existing.slice(0, 8).map(name => `repos: updating .office/plugins/${name}`));
  const firstCurrent = lines.findIndex(line => line.endsWith(": current"));

  expect(firstCurrent).toBeGreaterThan(-1);
  expect(lines.indexOf("repos: updating .office/plugins/i")).toBeGreaterThan(firstCurrent);
  expect(lines.filter(line => line.endsWith(": current"))).toHaveLength(9);
  expect(summarize([])).toBe("already in sync");
});

test("sync counts failures independently of diagnostic wording", () => {
  expect(summarize(["FAILED is part of this note"])).toBe("1 other change");
  expect(summarize([failure("source unavailable")])).toBe("1 failed");
});

test("a full sync reports its change lines as notes and FAILED lines as errors while returning them", async () => {
  const office = join(dir, "office");

  mkdirSync(office);
  writeFileSync(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  git(["init", "--quiet", office]);

  const seen: Array<{ kind: string; text: string }> = [];

  const seeing = (kind: string) => (text: string) => Effect.sync(() => {
    seen.push({ kind, text });
  });

  const stage = { ...silentStage, note: seeing("note"), error: seeing("error") };
  const changes = await sync(await readOffice(office), { stage });

  expect(changes.length).toBeGreaterThan(0);
  expect(seen.map((entry) => entry.text)).toEqual(changes);
  expect(seen.every((entry) => (entry.kind === "error") === entry.text.startsWith("FAILED"))).toBe(true);
});

test("packages-only sync applies changed settings and plugin links without visiting unrelated Git remotes", async () => {
  const pkg = join(dir, "packages/demo");
  const upstream = join(dir, "unavailable");

  mkdirSync(join(pkg, "plugin"), { recursive: true });
  writePackage(join(pkg, "office.ts"), pluginDefinition("plugin", { fields: `settings: ${settingsSchema({ title: "Before" })},` }), { dependencies: ["opencode"] });
  // From source, a local package resolves its @office imports through the published set.
  writeFileSync(join(dir, "office.yaml"), "name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  await sync(await readOffice(dir), { scope: "packages" });
  writeFileSync(join(dir, "office.yaml"), `name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{ name: demo, settings: { title: After } }, { name: references, settings: { entries: [{ name: docs, url: ${upstream} }] } }]\nplugins: [{ name: other, repo: ${upstream} }]\n`);

  const changes = await sync(await readOffice(dir), { scope: "packages" });

  expect(changes.filter(line => line.startsWith("FAILED"))).toEqual([]);
  expect((await run(readAppliedSettings(dir, "demo"))).title).toBe("After");
  // Settings are the office's runtime state, not the local package's source.
  expect(existsSync(join(pkg, ".settings.json"))).toBe(false);
  expect(existsSync(join(dir, ".opencode/plugins/demo"))).toBe(true);

  for (const path of ["references/docs", ".opencode/plugins/other"]) {
    expect(existsSync(join(dir, path))).toBe(false);
  }
});

test("a fresh clone of a commit holds the receipts and every seed they name, byte for byte, under core.autocrlf, and Git offers nothing else of .office/", async () => {
  const office = join(dir, "office");
  const clone = join(dir, "clone");
  const committer = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=true"];

  // Git would turn the CRLF file's endings to LF at add, and the LF file's to CRLF at checkout.
  writePackage(join(office, "packages/demo/office.ts"), seedingDefinition([{ destination: "notes", source: "starter" }]));
  mkdirSync(join(office, "packages/demo/starter"));
  writeFileSync(join(office, "packages/demo/starter/AGENTS.md"), "# Notes\r\n\r\nWindows endings.\r\n");
  writeFileSync(join(office, "packages/demo/starter/README.md"), "# Notes\n\nUnix endings.\n");
  writeFileSync(join(office, "office.yaml"), "name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{ name: demo }]\n");
  git(["init", "--quiet", office]);

  const changes = await sync(await readOffice(office), { scope: "packages" });

  expect(changes.filter(line => line.startsWith("FAILED"))).toEqual([]);
  const receipts = [...(await run(readReceipts(office))).values()].flatMap(receipt => ("sha256" in receipt ? [receipt.sha256] : []));

  expect(receipts).toHaveLength(2);

  // A sync with no seed to copy still restores an edited or removed guard.
  for (const edit of [() => writeFileSync(join(office, ".office/seeds/.gitattributes"), "* text\n"), () => rmSync(join(office, ".office/seeds/.gitattributes"))]) {
    edit();
    expect(await sync(await readOffice(office), { scope: "packages" })).toContain("package seeds: wrote .office/seeds/.gitattributes");
    expect(readFileSync(join(office, ".office/seeds/.gitattributes"), "utf8")).toBe("* -text -filter -ident -working-tree-encoding\n");
  }

  // Of .office/, Git offers the seed store alone: its seeds, its receipts and its .gitattributes.
  const offered = git(["status", "--porcelain", "--untracked-files=all"], office).split("\n").filter(line => line.slice(3).startsWith(".office/"));

  expect(offered.sort()).toEqual([".gitattributes", "receipts.json", ...receipts].map(name => `?? .office/seeds/${name}`).sort());
  git([...committer, "add", ".office/seeds"], office);
  git([...committer, "commit", "--quiet", "-m", "seeds"], office);
  git(["-c", "core.autocrlf=true", "clone", "--quiet", "--config", "core.autocrlf=true", office, clone]);

  // The committed bytes hash to their names too, so a conversion at add would show even where checkout undoes it.
  expect(await run(readReceipts(clone))).toEqual(await run(readReceipts(office)));

  for (const hash of receipts) {
    expect(sha256(execFileSync("git", ["show", `HEAD:.office/seeds/${hash}`], { cwd: clone }))).toBe(hash);
    expect(sha256(readFileSync(join(clone, ".office/seeds", hash)))).toBe(hash);
  }
});

// One full sync: the block is written after plugins and skills are both linked, after the owner's
// lines, and a second sync leaves it alone.
test("sync of an office that is a Git worktree excludes its plumbing in the exclude file its repository shares", async () => {
  const main = join(dir, "main");
  const office = join(dir, "office");
  const upstream = join(dir, "upstream");
  const exclude = join(main, ".git/info/exclude");

  mkdirSync(upstream);
  git(["init", "--quiet", upstream]);
  writeFileSync(join(upstream, "index.js"), "export default {}\n");
  git(["add", "-A"], upstream);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "one"], upstream);
  mkdirSync(main);
  git(["init", "--quiet", main]);
  git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "init"], main);
  git(["worktree", "add", "--quiet", office], main);
  mkdirSync(join(main, ".git/info"), { recursive: true });
  writeFileSync(exclude, "# mine\n");
  writeFileSync(join(office, "office.yaml"), `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nplugins: [{ name: demo, repo: ${upstream} }]\n`);

  const changes = await sync(await readOffice(office));
  const block = `# mine\n${excludeStart}\n/.office/*\n/.office/runtime/\n!/.office/seeds/\n/packages/node_modules/\n/.opencode/plugins/demo\n/.opencode/plugins/office\n/.opencode/plugins/references\n${excludeEnd}\n`;

  expect(changes.filter(line => line.startsWith("FAILED"))).toEqual([]);
  expect(changes).toContain("excluded /.opencode/plugins/demo from commits (info/exclude)");
  expect(readFileSync(join(office, ".opencode/plugins/demo/index.js"), "utf8")).toBe("export default {}\n");
  expect(readlinkSync(join(office, ".opencode/plugins/demo"))).toBe("../../.office/plugins/demo");
  expect(readFileSync(exclude, "utf8")).toBe(block);
  expect(git(["status", "--porcelain", "--untracked-files=all"], office)).not.toMatch(/\.office|\.opencode\/(plugins|skills)/);
  expect((await sync(await readOffice(office))).filter(line => line.includes("exclude"))).toEqual([]);
  expect(readFileSync(exclude, "utf8")).toBe(block);
});

/** An office with Office's copies and links and the owner's entries beside them. */
function linkedOffice(office: string) {
  const link = (target: string, path: string) => {
    mkdirSync(dirname(join(office, path)), { recursive: true });
    symlinkSync(target, join(office, path));
  };

  const file = (path: string, text: string) => {
    mkdirSync(dirname(join(office, path)), { recursive: true });
    writeFileSync(join(office, path), text);
  };

  file("office.yaml", `name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nplugins: [{ name: imported, repo: ${join(dir, "remote")} }]\n`);
  file(".opencode/plugins/office/index.js", "export default {}\n");
  file(".office/opencode/copies.json", JSON.stringify({ copies: [".opencode/plugins/office"] }));
  file("skills/alpha/SKILL.md", "---\nname: alpha\ndescription: fixture\n---\n");
  file(".opencode/plugins/owner-plugin/index.js", "export default {}\n");
  file(".opencode/skills/owner-skill/SKILL.md", "---\nname: owner-skill\ndescription: fixture\n---\n");
  file(".agents/skills/owner-skill/SKILL.md", "---\nname: owner-skill\ndescription: fixture\n---\n");
  link("../../packages/common/plugin", ".opencode/plugins/common");
  link("../../.office/plugins/imported", ".opencode/plugins/imported");
  // A link a package's sync placed, excluded only because that sync names it.
  link("../../skills/alpha", ".agents/skills/alpha");
}

test("info/exclude: a malformed block is left alone and reported, CRLF endings are kept, and the file is replaced whole", async () => {
  const office = join(dir, "office");
  const exclude = join(office, ".git/info/exclude");
  linkedOffice(office);
  git(["init", "--quiet", office]);
  const plumbing = async () => (await run(excludePlumbing(await readOffice(office), []))).map(changeText);
  const lines = ["/.office/*", "/.office/runtime/", "/packages/node_modules/", "/.opencode/plugins/common", "/.opencode/plugins/imported", "/.opencode/plugins/office"];
  const block = (eol: string) => [excludeStart, ...lines, excludeEnd].map(line => line + eol).join("");

  // A start without an end (an end without a start, duplicates): nothing is guessed or rewritten.
  for (const text of [
    `# mine\n${excludeStart}\n/.office/\n/owner-after\n`,
    `# mine\n/owner-before\n${excludeEnd}\n`,
    `${block("\n")}/owner-between\n${block("\n")}`,
    `/owner\n${excludeEnd}\n${excludeStart}\n`,
  ]) {
    writeFileSync(exclude, text);
    const report = await plumbing();
    expect(report).toEqual([expect.stringMatching(/^FAILED .*not one block; left unchanged/)]);
    expect(readFileSync(exclude, "utf8")).toBe(text);
  }

  // CRLF: the block is recognized and kept CRLF, with the owner's lines as they were.
  writeFileSync(exclude, `# mine\r\n/owner\r\n${block("\r\n")}/after\r\n`);
  expect(await plumbing()).toEqual([]);
  writeFileSync(exclude, `# mine\r\n/owner\r\n${block("\r\n").replace("/.opencode/plugins/common\r\n", "")}`);
  expect(await plumbing()).toEqual(["excluded /.opencode/plugins/common from commits (info/exclude)"]);
  expect(readFileSync(exclude, "utf8")).toBe(`# mine\r\n/owner\r\n${block("\r\n")}`);

  // The owner's lines stay, every one, the block after them.
  writeFileSync(exclude, "/.opencode/plugins/private-wip/\n", { mode: 0o600 });
  // A common umask, so a narrower mode than 0644 shows (a 077 umask would hide it).
  const umask = process.umask(0o022);

  try {
    expect(await plumbing()).toContain("excluded /.office/* from commits (info/exclude)");
  } finally {
    process.umask(umask);
  }

  expect(readFileSync(exclude, "utf8")).toBe(`/.opencode/plugins/private-wip/\n${block("\n")}`);
  // Replaced whole by rename, as 0644 under the umask, leaving no temporary file.
  expect(statSync(exclude).mode & 0o777).toBe(0o644);
  expect(readdirSync(dirname(exclude))).toEqual(["exclude"]);
});

const plumbingBlock = (lines: Array<string>) => [excludeStart, "/.office/*", "/.office/runtime/", "/packages/node_modules/", ...lines, excludeEnd].join("\n");

test("info/exclude holds Office's plumbing in one block after the owner's lines, leaving the owner's entries to commit", async () => {
  const office = join(dir, "office");
  const exclude = join(office, ".git/info/exclude");
  linkedOffice(office);

  // Without Git, nothing is written and no repository is made.
  expect(await run(excludePlumbing(await readOffice(office), []))).toEqual([]);
  expect(existsSync(join(office, ".git"))).toBe(false);

  git(["init", "--quiet", office]);
  writeFileSync(join(office, ".gitignore"), "/repos/\n");
  // The owner's lines around a block that holds other lines than office sync wants.
  writeFileSync(exclude, `# the owner's\n*.log\n${excludeStart}\n/.office/\n${excludeEnd}\n/after\n`);
  const all = plumbingBlock(["/.agents/skills/alpha", "/.opencode/plugins/common", "/.opencode/plugins/imported", "/.opencode/plugins/office"]);
  const changes = await run(excludePlumbing(await readOffice(office), [], [".agents/skills/alpha"]));

  expect(changes).toContain("excluded /.office/* from commits (info/exclude)");
  expect(changes).toContain("stopped excluding /.office/ from commits (info/exclude)");
  expect(readFileSync(exclude, "utf8")).toBe(`# the owner's\n*.log\n${all}\n/after\n`);

  const staged = git(["add", "-A", "--dry-run"], office).split("\n").map(line => line.replace(/^add '(.*)'$/, "$1"));
  expect(staged.filter(line => /^(\.office\/|\.opencode\/plugins\/(common|imported|office)$|\.agents\/skills\/alpha$)/.test(line))).toEqual([]);
  expect(staged).toContain(".opencode/plugins/owner-plugin/index.js");
  expect(staged).toContain(".opencode/skills/owner-skill/SKILL.md");
  expect(staged).toContain(".agents/skills/owner-skill/SKILL.md");

  // An excluded path is written literally: pattern characters name only that path.
  mkdirSync(join(office, "odd"));

  for (const name of ["a*b?[c] ", "axb_c "]) {
    writeFileSync(join(office, "odd", name), "");
  }
  await run(excludePlumbing(await readOffice(office), [], [".agents/skills/alpha", "odd/a*b?[c] "]));
  expect(readFileSync(exclude, "utf8")).toContain("\n/odd/a\\*b\\?\\[c]\\ \n");
  expect(git(["status", "--porcelain", "--untracked-files=all"], office).split("\n").filter(line => line.includes("odd/"))).toEqual(['?? "odd/axb_c "']);
  rmSync(join(office, "odd"), { recursive: true });

  // Withdrawn entries leave the block, which stays in place; the owner's lines around it stay.
  rmSync(join(office, ".opencode/plugins/common"));
  const withdrawn = await run(excludePlumbing(await readOffice(office), []));

  expect(withdrawn).toContain("stopped excluding /.opencode/plugins/common from commits (info/exclude)");
  expect(withdrawn).toContain("stopped excluding /.agents/skills/alpha from commits (info/exclude)");
  expect(readFileSync(exclude, "utf8")).toBe(`# the owner's\n*.log\n${plumbingBlock(["/.opencode/plugins/imported", "/.opencode/plugins/office"])}\n/after\n`);

  // Committed folders packages declare are taken back out, sorted; an empty list drops them again.
  const kept = ["/.opencode/plugins/imported", "/.opencode/plugins/office"];
  const committed = [excludeStart, "/.office/*", "/.office/runtime/", "!/.office/alpha/", "!/.office/notes/", "/packages/node_modules/", ...kept, excludeEnd].join("\n");
  mkdirSync(join(office, ".office/notes"));
  writeFileSync(join(office, ".office/notes/x.md"), "x\n");
  expect(await run(excludePlumbing(await readOffice(office), [".office/notes/", ".office/alpha/"]))).toEqual(["stopped excluding /.office/alpha/ from commits (info/exclude)", "stopped excluding /.office/notes/ from commits (info/exclude)"]);
  expect(readFileSync(exclude, "utf8")).toBe(`# the owner's\n*.log\n${committed}\n/after\n`);
  expect(git(["status", "--porcelain", "--untracked-files=all"], office).split("\n").filter(line => line.includes(".office/"))).toEqual(["?? .office/notes/x.md"]);
  expect(await run(excludePlumbing(await readOffice(office), []))).toEqual(["excluded /.office/alpha/ from commits (info/exclude)", "excluded /.office/notes/ from commits (info/exclude)"]);
  expect(readFileSync(exclude, "utf8")).toBe(`# the owner's\n*.log\n${plumbingBlock(kept)}\n/after\n`);
  expect(git(["status", "--porcelain", "--untracked-files=all"], office)).not.toContain(".office/");
});

test("the applied settings' folder is excluded at once, owner lines kept, and the whole block that follows keeps it without reporting it again", async () => {
  const office = join(dir, "office");
  const exclude = join(office, ".git/info/exclude");

  linkedOffice(office);
  git(["init", "--quiet", office]);
  writeFileSync(exclude, "# mine\n/owner\n");

  expect((await run(excludeAppliedSettings(await readOffice(office)))).map(changeText)).toEqual(["excluded /.office/runtime/ from commits (info/exclude)"]);
  expect(readFileSync(exclude, "utf8")).toBe(`# mine\n/owner\n${excludeStart}\n/.office/runtime/\n${excludeEnd}\n`);
  expect(await run(excludeAppliedSettings(await readOffice(office)))).toEqual([]);
  expect((await run(excludePlumbing(await readOffice(office), []))).map(changeText)).not.toContain("excluded /.office/runtime/ from commits (info/exclude)");
  expect(readFileSync(exclude, "utf8")).toStartWith(`# mine\n/owner\n${excludeStart}\n/.office/*\n/.office/runtime/\n`);
});

test("applied settings exclusion respects Git's directory rules and refuses tracked snapshots", async () => {
  const snapshot = ".office/runtime/settings.json";
  const path = join(dir, snapshot);
  const ignore = join(dir, ".gitignore");
  const yaml = "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n";

  git(["init", "-q"], dir);
  writeFileSync(join(dir, "office.yaml"), yaml);
  const office = await readOffice(dir);
  await run(prepareAppliedSettings(office));
  const exclude = () => run(excludeAppliedSettings(office));
  const negation = "/owner-ignored\n!/.office/runtime/\n";

  writeFileSync(ignore, negation);
  expect(await exclude()).toContainEqual({ failure: expect.stringContaining(".gitignore:2:!/.office/runtime/ re-includes .office/runtime") });
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(ignore, "utf8")).toBe(negation);

  writeFileSync(ignore, `/owner-ignored\n!/${snapshot}\n`);
  expect(await exclude()).toEqual([]);
  expect(git(["check-ignore", "-v", snapshot], dir)).toContain("info/exclude:");

  writeFileSync(path, "previous snapshot");
  const owner = () => ({
    snapshot: readFileSync(path, "utf8"), inode: statSync(path).ino, ignore: readFileSync(ignore, "utf8"),
    exclude: readFileSync(join(dir, ".git/info/exclude"), "utf8"), index: git(["ls-files", "--stage"], dir),
    yaml: readFileSync(join(dir, "office.yaml"), "utf8"),
  });

  writeFileSync(ignore, negation);
  const before = owner();
  expect(await exclude()).toContainEqual({ failure: expect.stringContaining("re-includes .office/runtime") });
  expect(owner()).toEqual(before);

  writeFileSync(ignore, "/owner-ignored\n");
  git(["add", "--force", snapshot], dir);
  const tracked = owner();
  expect(git(["check-ignore", "--no-index", "-q", snapshot], dir)).toBe("");
  expect(await exclude()).toContainEqual({ failure: expect.stringContaining(`${snapshot} is tracked in Git's index`) });
  expect(owner()).toEqual(tracked);
});

test("an immediate exclusion update changes only its paths' lines, literally, so Git sees an owner's replacement", async () => {
  const office = join(dir, "office");
  const exclude = join(office, ".git/info/exclude");

  const ignored = (path: string) => {
    try {
      return git(["check-ignore", path], office) === path;
    } catch {
      return false;
    }
  };

  linkedOffice(office);
  git(["init", "--quiet", office]);
  // Before any sync wrote a block, removing nothing writes nothing.
  expect(await run(updateExcluded(await readOffice(office), { remove: [".agents/skills/alpha"] }))).toEqual([]);
  expect(existsSync(exclude) ? readFileSync(exclude, "utf8") : "").not.toContain(excludeStart);
  await run(excludePlumbing(await readOffice(office), [], [".agents/skills/alpha", ".agents/skills/b*"]));
  const before = readFileSync(exclude, "utf8");
  writeFileSync(exclude, `# the owner's\n${before}/after\n`);
  mkdirSync(join(office, ".agents/skills/alpha"), { recursive: true });
  writeFileSync(join(office, ".agents/skills/alpha/SKILL.md"), "the owner's\n");

  expect(ignored(".agents/skills/alpha")).toBe(true);
  expect(await run(updateExcluded(await readOffice(office), { add: [".agents/skills/gamma"], remove: [".agents/skills/alpha", ".agents/skills/b*"] }))).toEqual([
    "excluded /.agents/skills/gamma from commits (info/exclude)",
    "stopped excluding /.agents/skills/alpha from commits (info/exclude)",
    String.raw`stopped excluding /.agents/skills/b\* from commits (info/exclude)`,
  ]);
  expect(readFileSync(exclude, "utf8")).toBe(`# the owner's\n${before.replace("/.agents/skills/alpha\n", "").replace("/.agents/skills/b\\*\n", "").replace(excludeEnd, `/.agents/skills/gamma\n${excludeEnd}`)}/after\n`);
  expect(ignored(".agents/skills/alpha/SKILL.md")).toBe(false);
  expect(ignored(".agents/skills/gamma")).toBe(true);
  expect(ignored(".opencode/plugins/common")).toBe(true);
});

test("an up's exclusion update fails, changing nothing, when the block can't be edited; an office outside Git needs none", async () => {
  const office = join(dir, "office");
  const exclude = join(office, ".git/info/exclude");

  linkedOffice(office);
  expect(await run(updateExcluded(await readOffice(office), { add: [".agents/skills/alpha"] }))).toEqual([]);
  git(["init", "--quiet", office]);
  writeFileSync(exclude, `${excludeStart}\n${excludeStart}\n${excludeEnd}\n`);
  expect((await failureOf(updateExcluded(await readOffice(office), { add: [".agents/skills/alpha"] }))).message).toContain(`has 2 "${excludeStart}" and 1 "${excludeEnd}" lines, not one block`);
  expect(readFileSync(exclude, "utf8")).toBe(`${excludeStart}\n${excludeStart}\n${excludeEnd}\n`);
});

test("a copy exclusion checks directory-only rules even before the copy exists", async () => {
  const office = join(dir, "office");
  const path = ".agents/skills/guide";

  linkedOffice(office);
  git(["init", "--quiet", office]);
  writeFileSync(join(office, ".gitignore"), `!/${path}/\n`);
  expect((await failureOf(updateExcluded(await readOffice(office), { add: [`${path}/`] }))).message).toContain(`Git doesn't ignore ${path}/`);
  expect(existsSync(join(office, path))).toBe(false);
});

test("a path a package's sync excludes must be a normalized office path outside .office/, on one line", () => {
  expect(excludedPath(".agents/skills/review")).toEqual(Result.succeed(".agents/skills/review"));

  for (const path of ["", "/etc/passwd", "../outside", "a/../b", ".office/skills/links.json", ".office", "two\nlines"]) {
    const checked = excludedPath(path);

    expect(Result.isFailure(checked) && checked.failure.message).toStartWith("can't exclude");
  }
});
