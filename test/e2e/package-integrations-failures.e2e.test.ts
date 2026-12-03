// Optional integrations that can't run, in the compiled office with the example packages: a
// selected provider whose public export breaks is its own failure, never taken for an unselected
// one, even when the consumer's settings would add nothing, and settings are checked against the
// consumer's one schema before any integration module is evaluated, its provider selected or not.
import { expect, test } from "bun:test";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { definitionFixture } from "../support/package-definition.fixture.ts";
import { copyExample, evaluated, json } from "../support/package-integrations.fixture.ts";

const { exe, write, read, fixture } = definitionFixture({ second: false, initialize: false });
const installed = (dir: string) => lstatSync(join(dir, ".office/packages/office")).ino;

const routing = (settings = "") => `  - name: chatgpt-routing\n${settings}`;

const provider = "  - name: mock-executor\n";

test("a selected provider whose public export breaks fails the command and admission, naming consumer, provider, module and cause, whatever the consumer's settings; nothing is published; deselected, the consumer runs without it", () => {
  const f = fixture("broken-export");
  const manifest = join(f.dir, "packages/mock-executor/package.json");

  copyExample(f);
  f.select(routing("    settings: { executor: { app: true } }\n") + provider);
  f.cli(0, "sync", "--packages");
  const published = installed(f.dir);

  write(manifest, read(manifest).replace('"exports": { ".": "./handles.ts" }', '"exports": {}'));
  evaluated(f);
  const failure = "package chatgpt-routing: integration @office/mock-executor (executor.ts): its module failed to load: Cannot find package '@office/mock-executor' imported from ";

  expect(f.cli(1, "chatgpt-routing", "direct")).toContain(failure);
  const sync = f.cli(1, "sync", "--packages");

  expect(sync).toContain(`FAILED ${failure}`);
  expect(sync).not.toContain("doesn't select");
  expect(installed(f.dir)).toBe(published);

  // Settings that add nothing don't skip the adapter: it still runs, and still fails.
  f.select(routing() + provider);
  expect(f.cli(1, "chatgpt-routing", "direct")).toContain(failure);

  // Deselected, the consumer runs without importing it.
  f.select(routing());
  evaluated(f);
  expect(json(exe, f, "chatgpt-routing", "direct")).toEqual(["gmail", "calendar"]);
  f.cli(0, "sync", "--packages");
  expect(evaluated(f)).toEqual([]);
});

test("a dormant integration's invalid setting and a conflicting route fail the command and sync naming the setting, before any integration module is evaluated, with the provider selected or not", () => {
  const f = fixture("dormant");

  copyExample(f);
  f.select(routing() + provider);
  f.cli(0, "sync", "--packages");
  const published = installed(f.dir);

  evaluated(f);

  for (const [settings, problem] of [
    ['{ executor: { app: "yes" } }', "packages.chatgpt-routing.settings.executor.app: Expected boolean"],
    ["{ routes: { gmail: executor }, executor: { app: false } }", "packages.chatgpt-routing.settings.executor.app: must be true while routes.gmail is executor or both"],
  ]) {
    for (const selected of [provider, ""]) {
      f.select(routing(`    settings: ${settings}\n`) + selected);
      expect(f.cli(1, "chatgpt-routing", "direct")).toContain(problem);
      expect(f.cli(1, "sync", "--packages")).toContain(`FAILED package chatgpt-routing: ${problem}`);
      expect(evaluated(f)).toEqual([]);
      expect(installed(f.dir)).toBe(published);
    }
  }
});
