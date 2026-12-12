import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Queue } from "effect";
import { events } from "../desktop/server/events.ts";
import { run } from "../../../test/support/effect.ts";
import { knowledgeApi, reviewFolder } from "../desktop/server/api.ts";

const scratch: Array<string> = [];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-desktop-"));
  scratch.push(dir);
  const root = join(dir, "knowledge");
  function write(path: string, body: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  const get = (path: string, file = "") => run(knowledgeApi(dir, "GET", path, new URLSearchParams({ path: file })));
  return { dir, root, write, get };
}

afterEach(() => {
  for (const path of scratch.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

test("article graph joins actual Markdown links and exact, ordered direct and via references without exposing record bodies", async () => {
  const { get, write } = fixture();
  write("articles/sub/first.md", `---
updated: 2026-01-04
---
# First

## Size

[Second](../second.md#intro) and [again](../second.md).
\`\`\`md
## Example only
[legacy](../../old.md)
\`\`\`

Provenance: [references](../../references/sub/first.md)
`);
  write("articles/second.md", "---\ndescription: Answer\n---\n# Second");
  write("old.md", "Legacy text");
  write("references/sub/first.md", `# References · First
- \`repo:one\` · code · observed 2026-01-01 · supports: Size; Other · via [test](../../evidence/sub/../test.md)
- [report](../../evidence/test.md)
- \`repo:two\` · code · observed 2026-01-03
Unrecognized text`);
  write("evidence/test.md", "---\nobserved: 2026-01-01\n---\n# Test\n## Origins\n1. one\n2. two\n## Output\nprivate output");
  const response = await get("/library");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const data = await response.json();
  expect(JSON.stringify(data)).not.toContain("private output");
  expect(data).toMatchObject({ items: [
    { title: "First", date: "2026-01-04", description: "", links: ["articles/second.md"],
      sections: [{ heading: "" }, { heading: "Size" }],
      refs: [
        { target: "evidence/test.md", supports: ["Size", "Other"], locator: true },
        { target: "evidence/test.md", supports: [] },
        { locator: true, supports: [] },
        { line: "Unrecognized text", entry: false },
      ] },
    { origins: 2, incoming: ["articles/sub/first.md"] },
    { title: "Second", description: "Answer", date: "", incoming: ["articles/sub/first.md"], issue: "Missing references/second.md" },
    { title: "old.md", legacy: true, incoming: [] },
  ] });
  expect(JSON.stringify(data)).not.toContain("Provenance:");
  expect(await (await get("/record", "evidence/test.md")).text()).toContain("private output");
});

test("undated articles remain readable; only authored citations join private records", async () => {
  const { get, write } = fixture();
  write("articles/solo.md", "---\ndescription: A standalone article\n---\n# Solo\n\nStill here.");
  expect(await (await get("/library")).json()).toMatchObject({ items: [
    { title: "Solo", description: "A standalone article", date: "", missingReferences: true,
      sections: [{ body: "\nStill here.\n" }] },
  ] });
  write("references/solo.md", [
    "# References · Solo",
    "Example · via [ignored](../evidence/other.md)",
    "- [Meeting · Notes](../sources/meeting.md)",
    "- `repo:test` · location · via [observation](../evidence/demo.md)",
  ].join("\r\n"));
  write("sources/meeting.md", "---\nkind: meeting\noccurred: 2026-05-09\n---\n# Meeting\nprivate statement");
  write("evidence/demo.md", "# Demo\n## Origins\n1. test\n```\n2. private output\n```");
  write("evidence/other.md", "# Other");
  const data = await (await get("/library")).json();
  expect(JSON.stringify(data)).not.toContain("private");
  expect(data).toMatchObject({ items: expect.arrayContaining([
    expect.objectContaining({ title: "Meeting", kind: "meeting", date: "2026-05-09", incoming: ["articles/solo.md"] }),
    expect.objectContaining({ title: "Demo", origins: 1, incoming: ["articles/solo.md"] }),
    expect.objectContaining({ title: "Other", incoming: [] }),
    expect.objectContaining({ title: "Solo", missingReferences: false }),
  ]) });
  expect(await (await get("/record", "sources/meeting.md")).text()).toContain("private statement");
});

test("missing, empty, reserved and symlinked paths never become a file browser", async () => {
  const { get, root, write, dir } = fixture();
  expect((await get("/library")).status).toBe(404);
  for (const path of ["AGENTS.md", "sources/README.md", ".cache/a.md", "origins.md", "sources/.hidden/a.md", "sources/password.env"]) {
    write(path, "private");
  }
  writeFileSync(join(dir, "outside.md"), "private");
  symlinkSync(dir, join(root, "evidence"));
  symlinkSync(dir, join(root, "sources/other"));
  symlinkSync(join(dir, "outside.md"), join(root, "sources/file.md"));
  expect(await (await get("/library")).json()).toEqual({ items: [], errors: [] });
  for (const path of ["../outside.md", "sources/../../outside.md", "sources/other/outside.md", "sources/file.md", "evidence/outside.md", "sources/.hidden/a.md", "sources/README.md", "sources/password.env"]) {
    expect((await get("/record", path)).status).toBe(404);
  }
  const other = fixture();
  symlinkSync(root, other.root);
  expect((await other.get("/library")).status).toBe(404);
});

test("review reads only this office's windows and receipts even when disabled; no database is created", async () => {
  const { get, dir } = fixture();
  const folder = reviewFolder(dir);
  expect(await (await get("/review")).json()).toEqual({ enabled: false, windows: [] });
  expect(existsSync(folder)).toBe(false);
  mkdirSync(folder, { recursive: true });
  scratch.push(folder);
  const file = join(folder, "review.sqlite");
  const db = new Database(file);
  db.run("CREATE TABLE review (start INTEGER, finish INTEGER, sessions TEXT, receipt TEXT)");
  db.run("INSERT INTO review VALUES (100,200,'private','No session activity'), (200,300,'private',NULL)");
  db.close();
  expect(await (await get("/review")).json()).toEqual({ enabled: false, windows: [
    { start: "1970-01-01T00:00:00.200Z", finish: "1970-01-01T00:00:00.300Z", receipt: null },
    { start: "1970-01-01T00:00:00.100Z", finish: "1970-01-01T00:00:00.200Z", receipt: "No session activity" },
  ] });
  expect(await (await fixture().get("/review")).json()).toEqual({ enabled: false, windows: [] });
  writeFileSync(file, "broken");
  expect(await (await get("/review")).text()).toContain("Cannot read");
});

test("live invalidations distinguish review changes from article changes and never carry a path or body", async () => {
  const { dir, write } = fixture();
  write("articles/a.md", "# First");
  const folder = reviewFolder(dir);
  mkdirSync(folder, { recursive: true });
  scratch.push(folder);
  const office = { dir, name: "fixture", launcher: "office" };
  await run(Effect.scoped(Effect.gen(function* () {
    const changes = yield* Queue.unbounded<string>();
    const invalidate = (key?: string) => { Queue.offerUnsafe(changes, key ?? ""); };
    yield* events({ office, invalidate }).pipe(Effect.forkScoped({ startImmediately: true }));
    const ready = yield* Queue.takeN(changes, 2);
    expect([...ready].sort()).toEqual(["library", "review"]);
    write("articles/a.md", "# Second");
    expect(yield* Queue.take(changes)).toBe("library");
    writeFileSync(join(folder, "review.sqlite"), "receipt");
    let key = yield* Queue.take(changes);
    while (key === "library") {
      key = yield* Queue.take(changes);
    }
    expect(key).toBe("review");
  })).pipe(Effect.timeout("2 seconds")));
});
