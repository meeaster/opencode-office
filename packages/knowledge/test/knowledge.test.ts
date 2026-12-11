import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Location } from "@opencode/plugin/effect";
import type { Skill } from "@opencode/plugin/effect";
import type { SessionHooks } from "@opencode/plugin/effect/session";
import { Effect, Schema } from "effect";

import { hookHandler, importPlugin, promptEvent, skillEditor, startPlugin } from "../../../test/support/plugin-office.fixture.ts";
import type { Host } from "../plugin/index.ts";
import { sync } from "../../../src/commands/sync.ts";
import { builtinFiles } from "../../../src/tool.ts";
import { run as runEffect } from "../../../test/support/effect.ts";
import { recordSharedTools, unmanaged } from "../../../test/support/sync.fixture.ts";
import { readOffice } from "../../../test/support/office.ts";

const scratch: Array<string> = [];
const checker = resolve(import.meta.dir, "../skills/knowledge-base/scripts/kb.mjs");

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-"));

  scratch.push(dir);

  return dir;
}

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function run(script: string, ...args: Array<string>) {
  const result = spawnSync("bun", [script, ...args], { encoding: "utf8" });

  return { status: result.status, text: result.stdout + result.stderr };
}

function base() {
  const root = join(temporary(), "knowledge");

  expect(run(checker, "init", root, "--name", "Test").status).toBe(0);
  write(join(root, "origins.md"), "# Origins\n\n## repo:example/system\n\nThe system.\n- Access: Read its repository.\n");
  write(join(root, "articles/system.md"), "---\ndescription: System ownership\nupdated: 2026-11-17\n---\n# System\n\n## Ownership\n\nThe platform team owns the system.\n\nProvenance: [references](../references/system.md)\n");
  write(join(root, "evidence/2026-11-17-system.md"), "---\ndescription: Repository ownership\nobserved: 2026-11-17\n---\n# Ownership\n\n## Findings\n\nPlatform owns it. [1]\n\n## Origins\n\n1. `repo:example/system` · CODEOWNERS\n");
  write(join(root, "references/system.md"), "# References · System\n\n- `repo:example/system` · CODEOWNERS · observed 2026-11-17 · supports: Ownership · via [look](../evidence/2026-11-17-system.md)\n");

  return root;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("distributed plugin registers its installed skill and discovers only articles, retaining legacy files and refreshing prompts", async () => {
  const office = temporary();
  const legacy = "---\ndescription: Older export guidance\n---\n# Export\n";

  write(join(office, "office.yaml"), "name: test\nopencode: { url: http://127.0.0.1:49374 }\npackages:\n  - name: knowledge\n");
  recordSharedTools(office);
  write(join(office, "knowledge/old/export.md"), legacy);
  write(join(office, "knowledge/AGENTS.md"), "# Existing local rules\n");
  await runEffect(sync(await readOffice(office)));

  expect(readFileSync(join(office, "knowledge/old/export.md"), "utf8")).toBe(legacy);
  expect(readFileSync(join(office, "knowledge/AGENTS.md"), "utf8")).toBe("# Existing local rules\n");
  expect((await runEffect(sync(await readOffice(office)))).map(String)).toEqual([expect.stringMatching(unmanaged)]);

  const files = await runEffect(builtinFiles("knowledge"));

  expect(files.has("skills/knowledge-base/scripts/kb.mjs")).toBe(true);
  expect([...files.keys()].some((path) => path.startsWith("test/"))).toBe(false);

  const installed = join(office, ".office/packages/knowledge");
  const link = join(office, "linked-plugin");

  symlinkSync(join(installed, "plugin"), link);

  const plugin = await importPlugin<Host>(join(link, "index.js"));
  const prompts: Array<(events: Partial<SessionHooks>) => Effect.Effect<void>> = [];
  const entries: Array<string> = [];
  const skills: Array<Skill.Info> = [];
  const registered = { dispose: Effect.void };
  const prompt = (sessionID: string) => Effect.runPromise(prompts[0]({ prompt: promptEvent(sessionID) }));

  const close = await startPlugin(plugin, {
    location: Schema.decodeUnknownSync(Location.Info)({ directory: join(office, "repo"), project: { id: "fixture", directory: office, canonical: office } }),
    experimental: { automation: { create: () => Effect.die("unexpected create"), list: () => Effect.die("unexpected list"), delete: () => Effect.die("unexpected delete") } },
    skill: {
      transform: callback => Effect.sync(() => {
        callback(skillEditor(skill => { skills.push(skill); }));

        return registered;
      }),
    },
    session: {
      create: () => Effect.die("unexpected create"), list: () => Effect.die("unexpected list"), switchModel: () => Effect.die("unexpected switch"),
      hook: (name, callback) => Effect.sync(() => {
        expect(String(name)).toBe("prompt");
        prompts.push(hookHandler(name, callback));

        return registered;
      }),
      instructions: { entry: { put: input => Effect.sync(() => { entries.push(String(input.value)); }) } },
    },
  });

  expect<string>(skills[0].id).toBe("knowledge-base");
  expect<string>(skills[0].path).toBe(join(installed, "skills/knowledge-base/SKILL.md"));
  expect(skills[0].content.startsWith("---")).toBe(false);
  expect(existsSync(join(dirname(skills[0].path), "references/articles.md"))).toBe(true);
  expect(run(join(dirname(skills[0].path), "scripts/kb.mjs"), "--help").status).toBe(0);

  write(join(office, "knowledge/articles/system.md"), "---\ndescription: System ownership\n---\n# System\n");

  for (const path of ["references/system.md", "sources/email/thread.md", "evidence/look.md", "old/README.md"]) {
    write(join(office, "knowledge", path), "---\ndescription: Excluded material\n---\n");
  }

  await prompt("ses_test");
  expect(entries[0]).toContain("knowledge/articles/system.md");
  expect(entries[0]).toContain("knowledge/old/export.md");
  expect(entries[0]).not.toContain("Excluded material");
  await prompt("ses_test");
  expect(entries).toHaveLength(1);
  write(join(office, "knowledge/articles/new.md"), "---\ndescription: Newly discovered\n---\n");
  await prompt("ses_test");
  expect(entries[1]).toContain("Newly discovered");
  await close();
});

test("checker accepts portable provenance and rejects missing metadata, unknown origins, headings and outside citations", () => {
  const root = base();

  expect(run(checker, "check", root).status).toBe(0);
  write(join(root, "articles/bad.md"), "# Bad\n");
  write(join(root, "references/system.md"), "# References\n\n- `repo:missing` · path · observed yesterday · supports: Absent\n- [session](../../session.md)\n- [remote](https://example.com)\n");

  const result = run(checker, "check", root);

  expect(result.status).toBe(1);
  expect(result.text).toContain("front matter needs `updated:`");
  expect(result.text).toContain("isn't in origins.md");
  expect(result.text).toContain("isn't a heading");
  expect(result.text).toContain("outside the knowledge base");
  expect(result.text).toContain("a file reference must link");
});

test("checker preserves evidence and non-thread sources and permits only byte-preserving thread appends in a nested git base", () => {
  const root = base();
  const office = dirname(root);
  const git = (...args: Array<string>) => execFileSync("git", ["-C", office, ...args], { encoding: "utf8" });
  const thread = "---\nkind: email\noccurred: 2026-11-17\ndescription: Ownership thread\n---\n# Thread\n\n## 2026-11-17 · Owner (platform)\n\nWe own it.\n";
  const statement = "---\nkind: statement\noccurred: 2026-11-17\ndescription: Ownership statement\n---\n# Statement\n\nWe own it.\n";

  write(join(root, "sources/email/ownership.md"), thread);
  write(join(root, "sources/statements/ownership.md"), statement);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");

  write(join(root, "sources/email/ownership.md"), `${thread}\n## 2026-11-18 · Owner (platform)\n\nStill true.\n`);
  expect(run(checker, "check", root).status).toBe(0);
  write(join(root, "sources/email/ownership.md"), thread.replace("We own", "They own"));
  write(join(root, "sources/statements/ownership.md"), `${statement}Extra.\n`);
  write(join(root, "evidence/2026-11-17-system.md"), readFileSync(join(root, "evidence/2026-11-17-system.md"), "utf8") + "Extra.\n");

  const result = run(checker, "check", root);

  expect(result.status).toBe(1);
  expect(result.text).toContain("evidence is never edited");
  expect(result.text.match(/only a thread may grow/g)).toHaveLength(2);
});

test("free-form migration remains explicit and format 1 migration refuses conflicts before writing", () => {
  const root = temporary();
  const legacy = "# Existing article\n";

  write(join(root, "legacy.md"), legacy);
  expect(run(checker, "init", root).status).toBe(1);
  expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
  write(join(root, "AGENTS.md"), "---\nknowledge-base-format: 1\n---\n# Local rules\n");
  const article = "---\ndescription: System\nupdated: 2026-11-17\n---\n# System\n\n## Ownership\n\nPlatform.\n\n## References\n\n- [statement](../sources/statements/owner.md)\n";

  write(join(root, "articles/system.md"), article);
  write(join(root, "references/system.md"), "# Existing provenance\n");
  expect(run(checker, "migrate", root).status).toBe(1);
  expect(readFileSync(join(root, "articles/system.md"), "utf8")).toBe(article);
  expect(readFileSync(join(root, "references/system.md"), "utf8")).toBe("# Existing provenance\n");
  rmSync(join(root, "references/system.md"));
  expect(run(checker, "migrate", root).status).toBe(0);
  expect(readFileSync(join(root, "articles/system.md"), "utf8")).not.toContain("## References");
  expect(readFileSync(join(root, "references/system.md"), "utf8")).toContain("../sources/statements/owner.md");
  expect(run(checker, "migrate", root).text).toContain("nothing changed");
  expect(readFileSync(join(root, "legacy.md"), "utf8")).toBe(legacy);
});

test("re-check listing exposes locators, dates and access methods without refreshing anything", () => {
  const root = base();
  const before = readFileSync(join(root, "references/system.md"), "utf8");
  const result = run(checker, "stale", root, "--article", "articles/system.md");

  expect(result.status).toBe(0);
  expect(result.text).toContain("CODEOWNERS");
  expect(result.text).toContain("2026-11-17");
  expect(result.text).toContain("Access: Read its repository.");
  expect(readFileSync(join(root, "references/system.md"), "utf8")).toBe(before);
});

test("maintenance scanner and checkpoint behavior", () => {
  execFileSync("python3", ["-B", "-m", "unittest", "discover", "-s", import.meta.dir, "-p", "test_review.py"]);
});
