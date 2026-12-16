import { workspaceSource } from "../../../test/support/package-source.ts";
// Packages' OpenCode config entries: what sync writes for the managed server, and what check says.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import type { Entries, Host, OfficeInfo } from "@office/core/sdk";
import { failureOf, run } from "../../../test/support/effect.ts";
import { writeAppliedSnapshot } from "../../../src/applied-settings.ts";
import { readEntries } from "../../../src/gather.ts";
import definition from "../office.ts";
import { opencode } from "../handles.ts";
import type { ConfigEntry } from "../handles.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "office-opencode-config-"));
  mkdirSync(join(root, "office"));
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const machineData = () => join(root, "state/data/opencode");
const written = () => join(machineData(), "config.json");

const entriesOf = (...added: Array<[owner: string, entry: ConfigEntry]>): Entries => registry =>
  readEntries(added.map(([owner, value]) => ({ id: opencode.config.id, value, owner, namespace: owner, settings: {}, source: workspaceSource(""), folder: "", root: "" })), registry);

const office = (): OfficeInfo => ({ dir: join(root, "office"), name: "test", launcher: "office" });

const host: Host = { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } };

const syncInputs = (entries: Entries) => ({ office: office(), entries, settings: { executor_app: false, ignore_claude_synced_skills: true, ignore_skill_folders: [] }, machineData: machineData(), exclude: () => Effect.void, updateExcluded: () => Effect.succeed([]) });

const prepare = (entries: Entries) => definition.prepareSync!({ ...syncInputs(entries), stagingDir: root, resolutionKey: "fixture" });
const publish = (entries: Entries) => prepare(entries).pipe(Effect.flatMap(plan => plan.publish(syncInputs(entries))));
const sync = (entries: Entries) => run(publish(entries));
const check = (entries: Entries) => run(definition.check!({ ...syncInputs(entries), host, machine: fakeMachine() }).pipe(Effect.map(results => results.filter(result => result.level !== "passed"))));

test("the package check uses defaults before sync and the published folders thereafter, regardless of desired settings", async () => {
  const inputs = syncInputs(entriesOf());
  inputs.settings.ignore_claude_synced_skills = false;
  const ignored = () => run(definition.check!({ ...inputs, host, machine: fakeMachine() }).pipe(Effect.map(results => results.filter(row => row.message.startsWith("ignored skill folders:")))));
  expect(await ignored()).toEqual([
    { level: "passed", message: expect.stringContaining("ignored skill folders: ~/.claude/skills/synced:") },
  ]);

  await run(writeAppliedSnapshot(inputs.office.dir, { opencode: { ignore_claude_synced_skills: false, ignore_skill_folders: ["published"] } }));
  expect(await ignored()).toEqual([
    { level: "passed", message: expect.stringContaining("published:") },
  ]);
});

const worktrees = ["worktrees", { key: "worktree.directory", value: "/office/worktrees" }] as [string, ConfigEntry];

test("sync merges the entries into one document for the managed server, and removes it when none is left", async () => {
  const entries = entriesOf(worktrees, ["notes", { key: "share", value: "manual" }]);

  await sync(entries);
  expect(JSON.parse(readFileSync(written(), "utf8"))).toEqual({ worktree: { directory: "/office/worktrees" }, share: "manual" });
  expect(await check(entries)).toEqual([]);

  await sync(entriesOf());
  expect(existsSync(written())).toBe(false);
  expect(await check(entriesOf())).toEqual([]);
});

test("a key the owner's own file sets is left out, and check names the key, the package and the file", async () => {
  const entries = entriesOf(worktrees, ["notes", { key: "share", value: "manual" }]);
  const plan = await run(prepare(entries));
  mkdirSync(join(root, "office/.opencode"));
  writeFileSync(join(root, "office/.opencode/opencode.jsonc"), '{\n  // the owner\'s\n  "worktree": { "directory": "/mine" },\n  "limit": 1e400,\n}\n');
  await run(plan.publish(syncInputs(entries)));
  expect(JSON.parse(readFileSync(written(), "utf8"))).toEqual({ share: "manual" });
  expect(await check(entries)).toEqual([{ level: "warning", message: "opencode.config: worktree.directory from the worktrees package is left out: .opencode/opencode.jsonc sets it" }]);

  await sync(entriesOf(worktrees));
  expect(existsSync(written())).toBe(false);
});

test("the owner's experimental block wins whole, as OpenCode reads it, and a key it sets to the same value is left out quietly", async () => {
  mkdirSync(join(root, "office/.opencode"));
  const owner = (experimental: Record<string, boolean>) => writeFileSync(join(root, "office/.opencode/opencode.jsonc"), JSON.stringify({ experimental, worktree: { directory: "/office/worktrees" } }));
  const entries = entriesOf(worktrees, ["fanout", { key: "experimental.codemode_agents", value: true }]);

  owner({ full_codemode: true });
  await sync(entries);
  expect(existsSync(written())).toBe(false);
  expect(await check(entries)).toEqual([{ level: "warning", message: "opencode.config: experimental.codemode_agents from the fanout package is left out: .opencode/opencode.jsonc sets experimental, which OpenCode reads as one block; add codemode_agents: true to it" }]);

  owner({ full_codemode: true, codemode_agents: true });
  expect(await check(entries)).toEqual([]);

  rmSync(join(root, "office/.opencode/opencode.jsonc"));
  await sync(entries);
  expect(JSON.parse(readFileSync(written(), "utf8"))).toEqual({ worktree: { directory: "/office/worktrees" }, experimental: { codemode_agents: true } });
});

test("check warns when the written document is out of date", async () => {
  const entries = entriesOf(worktrees);

  expect(await check(entries)).toEqual([{ level: "warning", message: expect.stringContaining("changed since the last sync; run office sync") }]);
});

test("names an object inherits are ordinary keys, and with no entries a malformed owner file blocks nothing", async () => {
  await sync(entriesOf(["notes", { key: "toString.__proto__", value: 1 }]));
  expect(readFileSync(written(), "utf8")).toBe('{\n  "toString": {\n    "__proto__": 1\n  }\n}\n');

  mkdirSync(join(root, "office/.opencode"));
  writeFileSync(join(root, "office/.opencode/opencode.json"), "{ not json");
  await sync(entriesOf());
  expect(existsSync(written())).toBe(false);
});

test("a key inside another package's key fails sync, naming both", async () => {
  const message = (await failureOf(publish(entriesOf(worktrees, ["other", { key: "worktree", value: {} }]))))?.message;

  expect(message).toContain("worktree.directory from the worktrees package and worktree from the other package overlap");
});

test("the OpenCode installer downloads a shell script and runs it without modifying PATH", async () => {
  const { install, installerText, installerUrl } = await import("../scripts/install.ts");
  const installer = '#!/bin/bash\nprintf "%s\\n" "$0" "$@" > "$HOME/ran"\nexit 3\n';
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => new URL(request.url).pathname === "/install" ? new Response(installer) : new Response("not found", { status: 404 }) });

  try {
    expect(installerUrl).toBe("https://opencode.ai/v2/install");
    expect(() => installerText(installerUrl, 200, "<html>")).toThrow("didn't answer with a shell script");
    expect(await install({ url: `${server.url.origin}/install`, env: { HOME: root, PATH: process.env.PATH } })).toBe(3);
    const [file, arg] = readFileSync(join(root, "ran"), "utf8").trim().split("\n");

    expect(file).toEndWith("/install.sh");
    expect(arg).toBe("--no-modify-path");
    expect(existsSync(file ?? "")).toBe(false);
    const failure = await install({ url: `${server.url.origin}/missing` }).then(() => "", String);

    expect(failure).toContain("answered 404");
  } finally {
    await server.stop(true);
  }
});
