// A package command's scalar edit of its own settings (CommandInputs.replaceSetting): one scalar
// changes, and both office.yaml's schema and the package's settings schema must accept the result.
import { Result } from "effect";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { settingsSchema } from "../../packages/skills/settings.ts";
import { loadOffice, replacePackageSetting } from "../../src/office.ts";
import type { PackageEntry } from "../../src/office.ts";
import { schemaSettings } from "../../src/loader/definitions/settings.ts";
import { EffectSettings, parseManifest } from "../../src/loader/sources/manifest-schema.ts";
import { readOffice } from "../support/office.ts";
import { failureOf, run } from "../support/effect.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-settings-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const old = "a".repeat(40);
const next = "b".repeat(40);

const text = `# The office.
name: demo
opencode: { mode: host, url: http://127.0.0.1:49374 }
packages:
  - name: knowledge # first
  - name: skills
    settings:
      # Where skills come from.
      sources:
        - folder: skills
        - repo: https://example.com/handbook.git
          ref: ${old}  # pinned
          track: main
          skills: [{ name: review, path: engineering/review }]
      enabled: [review]
`;

const manifest = parseManifest("skills", { settings: new EffectSettings(settingsSchema) });

function validate(entry: PackageEntry) {
  if (Result.isFailure(manifest)) {
    throw new Error(manifest.failure.join("; "));
  }

  return schemaSettings({ entry }, manifest.success, "packages/skills/office.ts");
}

const file = () => readFileSync(join(dir, "office.yaml"), "utf8");

function replace(path: Array<string | number>, value: string | number | boolean, name = "skills") {
  return replacePackageSetting(dir, name, path, value, validate);
}

test("only the targeted scalar changes, comments and every other setting kept, and the settings returned read the new value", async () => {
  writeFileSync(join(dir, "office.yaml"), text);

  const settings = await run(replace(["sources", 1, "ref"], next));

  expect(file()).toBe(text.replace(old, next));
  expect(settings).toEqual({ sources: [{ folder: "skills" }, { repo: "https://example.com/handbook.git", ref: next, track: "main", skills: [{ name: "review", path: "engineering/review" }] }], enabled: ["review"] });
  expect((await readOffice(dir)).packages.find(entry => entry.name === "skills")?.settings).toEqual(settings);
});

test("a value the package's schema refuses, or a document office.yaml's schema refuses, is never written", async () => {
  writeFileSync(join(dir, "office.yaml"), text);

  expect((await failureOf(replace(["sources", 1, "ref"], "main"))).message).toContain("packages.skills.settings.sources.1.ref: the package's settings would not be valid");
  expect(file()).toBe(text);

  // The document breaks elsewhere: the edit checks the whole document.
  writeFileSync(join(dir, "office.yaml"), `${text}minimum_release_age: banana\n`);
  expect((await failureOf(replacePackageSetting(dir, "skills", ["sources", 1, "ref"], next, validate))).message).toContain("office.yaml would not be valid");
  expect(file()).toBe(`${text}minimum_release_age: banana\n`);
});

test("a path to no scalar, outside the settings or of a package without an entry changes nothing", async () => {
  writeFileSync(join(dir, "office.yaml"), text);

  expect((await failureOf(replace(["sources", 1], next))).message).toContain("packages.skills.settings.sources.1: office.yaml has no setting there to replace");
  expect((await failureOf(replace(["sources", 1, "branch"], next))).message).toContain("office.yaml has no setting there to replace");
  expect((await failureOf(replace(["..", "name"], next))).message).toContain("office.yaml has no setting there to replace");
  expect((await failureOf(replace([], next))).message).toContain("a setting path is one or more keys and list positions");
  expect((await failureOf(replace(["enabled", 0], "review", "cron"))).message).toContain("packages.cron.settings.enabled.0: office.yaml has no entry for package cron");
  expect(file()).toBe(text);
});

const anything = (entry: PackageEntry) => Result.succeed(entry.settings ?? {});

test("a value with flow punctuation or several lines reads back as exactly that value, in flow and block collections alike", async () => {
  const flow = `name: demo
opencode: { mode: host, url: http://127.0.0.1:49374 }
packages:
  - name: notes
    settings: { title: plain, tags: [a, b] } # flow
  # between
  - name: knowledge
`;

  const blocks = `name: demo
opencode: { mode: host, url: http://127.0.0.1:49374 }
packages:
  - name: notes
    settings:
      title: | # kept
        first
        second
      after: x # also kept
`;

  writeFileSync(join(dir, "office.yaml"), flow);
  await run(replacePackageSetting(dir, "notes", ["title"], "x, y: {z} # not a comment", anything));
  await run(replacePackageSetting(dir, "notes", ["tags", 1], "]&*", anything));
  expect(file()).toBe(flow.replace("plain", JSON.stringify("x, y: {z} # not a comment")).replace("b]", `${JSON.stringify("]&*")}]`));
  expect((await readOffice(dir)).packages[0].settings).toEqual({ title: "x, y: {z} # not a comment", tags: ["a", "]&*"] });

  writeFileSync(join(dir, "office.yaml"), blocks);
  await run(replacePackageSetting(dir, "notes", ["title"], "one\ntwo", anything));
  expect(file()).toBe(blocks.replace("| # kept\n        first\n        second\n", "\"one\\ntwo\" # kept\n"));
  expect((await readOffice(dir)).packages[0].settings).toEqual({ title: "one\ntwo", after: "x" });
});

const titleEntry = (title: string) => `name: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: notes\n    settings:\n      title: ${title}`;

test("a block scalar's header keeps its exact spacing, comment and line ending, and the file its final bytes", async () => {
  const cases: Array<[string, string]> = [
    [titleEntry("|  # keep-final-byte"), titleEntry(`"one\\ntwo"  # keep-final-byte`)],
    [titleEntry("|-2   # spaced\n        first\n        second"), titleEntry(`"one\\ntwo"   # spaced`)],
    [titleEntry(">+\n        first\n\n      after: x\n"), titleEntry(`"one\\ntwo"\n      after: x\n`)],
    [titleEntry("|  # crlf\r\n        first\r\n      after: x\r\n").replaceAll(/(?<!\r)\n/g, "\r\n"), titleEntry(`"one\\ntwo"  # crlf\r\n      after: x\r\n`).replaceAll(/(?<!\r)\n/g, "\r\n")],
    [titleEntry("|\r\n        first\r\n      after: x\r\n").replaceAll(/(?<!\r)\n/g, "\r\n"), titleEntry(`"one\\ntwo"\r\n      after: x\r\n`).replaceAll(/(?<!\r)\n/g, "\r\n")],
  ];

  for (const [before, after] of cases) {
    writeFileSync(join(dir, "office.yaml"), before);
    await run(replacePackageSetting(dir, "notes", ["title"], "one\ntwo", anything));
    expect(file()).toBe(after);
    expect((await readOffice(dir)).packages[0].settings?.title).toBe("one\ntwo");
  }
});

const pinnedSource = (ref: string, after: string) => `# The office.\r\nname: demo\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages:\n  - name: skills\n    settings:\n      enabled: [review] # chosen\r\n      sources:\n        - repo: https://example.com/handbook.git\n          skills: [{ name: review, path: engineering/review }]\n          ref: ${ref}${after}`;

test("a block-scalar pin keeps its header's own line ending when its body's differs, and every byte after it", async () => {
  const following = "          # after the pin\r\n          track: main\n      # trailing\r\n";

  const cases: Array<[string, string]> = [
    [pinnedSource(`|-  # pin\r\n            ${old}\n`, following), pinnedSource(`${next}  # pin\r\n`, following)],
    [pinnedSource(`|2-\n            ${old}\r\n`, following), pinnedSource(`${next}\n`, following)],
    [pinnedSource(`|-2 # pin\r\n            ${old}\n`, following.replaceAll("\r\n", "\n")), pinnedSource(`${next} # pin\r\n`, following.replaceAll("\r\n", "\n"))],
    [pinnedSource(`|-  # pin\r\n            ${old}`, ""), pinnedSource(`${next}  # pin`, "")],
  ];

  for (const [before, after] of cases) {
    writeFileSync(join(dir, "office.yaml"), before);
    const settings = await run(replace(["sources", 0, "ref"], next));

    expect(file()).toBe(after);
    expect(settings.sources).toMatchObject([{ ref: next }]);
    expect((await readOffice(dir)).packages.find(entry => entry.name === "skills")?.settings).toEqual(settings);
  }
});

test("a value shared through an anchor, in the same entry or another package's, is never replaced", async () => {
  const scalar = `name: demo
opencode: { mode: host, url: http://127.0.0.1:49374 }
packages:
  - name: notes
    settings: { ref: &pin old, copy: *pin }
`;

  const across = `name: demo
opencode: { mode: host, url: http://127.0.0.1:49374 }
packages:
  - name: notes
    settings: &shared
      ref: old
  - name: other
    settings: *shared
`;

  for (const shared of [scalar, across]) {
    writeFileSync(join(dir, "office.yaml"), shared);
    expect((await failureOf(replacePackageSetting(dir, "notes", ["ref"], "new", anything))).message).toContain("packages.notes.settings.ref: office.yaml would change more than that setting");
    expect(file()).toBe(shared);
  }
});

test("Socket Firewall is on unless sfw's enabled turns it off", async () => {
  writeFileSync(join(dir, "office.yaml"), "name: firewall\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
  expect((await readOffice(dir)).socketFirewall).toBe(true);

  writeFileSync(join(dir, "office.yaml"), "name: firewall\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  sfw: { version: 1.16.0, enabled: false }\n");
  expect((await readOffice(dir)).socketFirewall).toBe(false);

  writeFileSync(join(dir, "office.yaml"), "name: firewall\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  sfw:\n    enabled: true\n");
  expect((await readOffice(dir)).socketFirewall).toBe(true);

  writeFileSync(join(dir, "office.yaml"), "name: firewall\nopencode: { mode: host, url: http://127.0.0.1:49374 }\ntools:\n  sfw: { enabled: off-ish }\n");
  expect((await failureOf(loadOffice(dir))).message).toContain("tools.sfw.enabled: must be true or false");
});
