import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sources } from "../../src/github.ts";
import { updateConfig } from "../../src/office.ts";
import { declaredAccess } from "../../src/loader/access.ts";
import { failureOf, run } from "../support/effect.ts";
import { readOffice } from "../support/office.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-github-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("office.yaml edits change only the fields they set, and an invalid value is never written", async () => {
  const text = "# The office.\nname: demo # its name\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n\nreferences: []\n\n# Plugins.\nplugins: []\n";

  writeFileSync(join(dir, "office.yaml"), text);

  const office = await run(updateConfig(await readOffice(dir), [[["git", "name"], "Demo: Person"], [["git", "email"], "demo@example.com"]]));

  expect(office.git).toEqual({ name: "Demo: Person", email: "demo@example.com" });
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(`${text}git:\n  name: "Demo: Person"\n  email: demo@example.com\n`);

  writeFileSync(join(dir, "office.yaml"), `${text}git:\n  name: "Demo: Person"\n  email: demo@example.com # who commits\n`);
  await run(updateConfig(office, [[["git", "credentials"], "gh"], [["git", "email"], "other@example.com"]]));
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(`${text}git:\n  name: "Demo: Person"\n  email: other@example.com # who commits\n  credentials: gh\n`);

  const saved = readFileSync(join(dir, "office.yaml"), "utf8");

  expect((await failureOf(updateConfig(office, [[["git", "email"], "not an email"]]))).message).toContain("git.email");
  expect(readFileSync(join(dir, "office.yaml"), "utf8")).toBe(saved);
});

test("setup reads the skills package's Git sources, from its access declaration, with the others; a folder source or no skills package adds none", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: skills\n    settings:\n      sources:\n        - folder: skills\n        - { repo: https://example.com/handbook.git, ref: abc, skills: [{ name: review, path: review }] }\n");
  const declared = await run(declaredAccess(await readOffice(dir)));

  expect(declared).toEqual({ sources: [{ owner: "skills", name: "source 2", url: "https://example.com/handbook.git", access: "read" }], problems: [] });
  expect(sources(await readOffice(dir), [], declared.sources)).toEqual([{ what: "skills source 2", url: "https://example.com/handbook.git", pushes: false }]);
  writeFileSync(join(dir, "office.yaml"), "name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  expect(await run(declaredAccess(await readOffice(dir)))).toEqual({ sources: [], problems: [] });
});
