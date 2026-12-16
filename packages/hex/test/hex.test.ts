// The hex package: what sync delivers, and what up and check do with the launcher's answers.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Predicate } from "effect";

import { failureOf, run } from "../../../test/support/effect.ts";
import { sharedToolsLock } from "../../../test/support/test-package.ts";
import { syncUnit, writeUnit } from "../../../test/support/typed-unit.ts";
import hex from "../office.ts";
import { fakeMachine } from "../../../test/support/host-machine.ts";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function folder(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  scratch.push(dir);

  return dir;
}

test("sync delivers the launcher, the plugin and its skill, and installs the launcher as ~/.local/bin/hex", async () => {
  const root = folder("hex-package-");
  const dir = join(root, "office");
  writeUnit(dir, {
    standard: { opencode: { server: { url: "http://127.0.0.1:49374" } } },
    imports: 'import { Hex } from "@office/core/hex";',
    program: "yield* Hex();",
  });
  writeFileSync(join(dir, "office.lock"), sharedToolsLock("  core:bun: { version: 1.4.4 }"));
  await syncUnit(dir);

  expect(readFileSync(join(dir, ".opencode/plugins/hex/index.js"), "utf8")).toContain("skills/hex/SKILL.md");
  expect(readFileSync(join(dir, ".office/packages/hex/skills/hex/SKILL.md"), "utf8")).toStartWith("---\nname: hex\n");
  expect(statSync(join(dir, ".office/packages/hex/bin/hex")).mode & 0o100).toBe(0o100);
  const fragment = readFileSync(join(dir, ".office/mise/hex.toml"), "utf8");
  expect(fragment).toContain('test -x \\"$HOME/.local/bin/hex\\"');
  expect(fragment).toContain(".office/packages/hex/scripts/install.ts");
});

test("the install script copies the launcher to ~/.local/bin/hex as an executable", () => {
  const home = folder("hex-home-");
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/install.ts")], { env: { HOME: home, PATH: process.env.PATH }, stderr: "pipe" });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(home, ".local/bin/hex"), "utf8")).toBe(readFileSync(join(import.meta.dir, "../bin/hex"), "utf8"));
  expect(statSync(join(home, ".local/bin/hex")).mode & 0o777).toBe(0o755);
});

/** An office whose delivered launcher is `script`, a stand-in for Hex that records its arguments in `calls`. */
function office(script: string) {
  const dir = folder("hex-office-");
  const launcher = join(dir, ".office/packages/hex/bin/hex");

  mkdirSync(join(launcher, ".."), { recursive: true });
  writeFileSync(launcher, `#!/bin/bash\necho "$*" >> "${join(dir, "calls")}"\n${script}\n`, { mode: 0o755 });

  const inputs = (settings: { opencode_in_wsl: boolean; mcp: boolean; model?: string }) => ({
    office: { dir, mode: "host" as const, name: "test", launcher: "office" },
    machineData: join(dir, "state/data/hex"),
    settings,
    entries: () => [],
    host: { timers: { set: () => Effect.succeed([]), clear: () => Effect.succeed([]), status: () => Effect.succeed([]) } },
    machine: fakeMachine(),
  });
  const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n");

  return { inputs, calls };
}

const table = (state: string) => `live-text        off      everyone  Show your words\nopencode-in-wsl  ${state}       everyone  Use an OpenCode service running in your default WSL distribution\n`;

test("up turns the opencode-in-wsl switch on, and with the setting off only checks Hex is there", async () => {
  const { inputs, calls } = office('[ "$1" = labs ] && echo "Turned opencode-in-wsl on."; [ "$1" = --version ] && echo "hex 3.8.1"; exit 0');

  expect(await run(hex.up!({ ...inputs({ opencode_in_wsl: true, mcp: true }), updateExcluded: () => Effect.succeed([]) }))).toEqual(["Turned opencode-in-wsl on."]);
  expect(await run(hex.up!({ ...inputs({ opencode_in_wsl: false, mcp: true }), updateExcluded: () => Effect.succeed([]) }))).toEqual([]);
  expect(calls()).toEqual(["labs on opencode-in-wsl", "--version"]);
});

test("up fails, and check warns, in the launcher's own words when Hex can't be reached", async () => {
  const said = "hex: Hex isn't installed for this Windows user; install it from https://anoma.ly/hex";
  const { inputs } = office(`echo "${said}" >&2; exit 127`);

  for (const opencode_in_wsl of [true, false]) {
    const failure = await failureOf(hex.up!({ ...inputs({ opencode_in_wsl, mcp: true }), updateExcluded: () => Effect.succeed([]) }));

    expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
    expect(failure.message).toBe(said);
    expect(await run(hex.check!(inputs({ opencode_in_wsl, mcp: true })))).toEqual([{ level: "warning", message: said }]);
  }
});

test("check reads the switch from hex labs list and warns only when the setting wants it on and it is off or missing", async () => {
  const on = office(`printf '%s' '${table("on")}'`);
  const off = office(`printf '%s' '${table("off")}'`);
  const missing = office("echo 'live-text  off  everyone  Show your words'");

  expect(await run(hex.check!(on.inputs({ opencode_in_wsl: true, mcp: true })))).toEqual([]);
  expect(on.calls()).toEqual(["labs list"]);
  expect(await run(hex.check!(off.inputs({ opencode_in_wsl: false, mcp: true })))).toEqual([]);
  expect(await run(hex.check!(off.inputs({ opencode_in_wsl: true, mcp: true })))).toEqual([{ level: "warning", message: expect.stringContaining("opencode-in-wsl Labs switch is off") }]);
  expect(await run(hex.check!(missing.inputs({ opencode_in_wsl: true, mcp: true })))).toEqual([{ level: "warning", message: expect.stringContaining("no opencode-in-wsl Labs switch") }]);
});
/** A stand-in for Hex whose `model list --json` selects `selected`, and whose `model install` refuses ids it doesn't list, as Hex does. */
function models(selected: string) {
  const list = JSON.stringify({ version: 6, status: "models", models: ["parakeet_unified_en", "cohere_transcribe_2"].map(id => ({ id, name: id, installed: id === selected, selected: id === selected, streams: false })) });

  return office(`case "$1 $2" in
  "model list") echo '${list}' ;;
  "model install") if [ "$3" = parakeet_unified_en ] || [ "$3" = cohere_transcribe_2 ]; then printf 'Downloading %s\\r50%%\\rSwitched to %s.\\n' "$3" "$3"; else echo "ggml_vulkan: Found 2 Vulkan devices:" >&2; echo "hex: unknown model \\\`$3\\\`; run \\\`hex model list\\\` for the ids" >&2; exit 1; fi ;;
esac`);
}

test("up installs the model the setting names unless Hex already selects it, and refuses an unknown id in Hex's words", async () => {
  const up = (stand: ReturnType<typeof models>, model: string) => hex.up!({ ...stand.inputs({ opencode_in_wsl: false, mcp: true, model }), updateExcluded: () => Effect.succeed([]) });
  const selected = models("cohere_transcribe_2");

  expect(await run(up(selected, "cohere_transcribe_2"))).toEqual([]);
  expect(selected.calls()).toEqual(["model list --json"]);

  const other = models("parakeet_unified_en");

  expect(await run(up(other, "cohere_transcribe_2"))).toEqual(["Switched to cohere_transcribe_2."]);
  expect(other.calls()).toEqual(["model list --json", "model install cohere_transcribe_2"]);

  const failure = await failureOf(up(models("parakeet_unified_en"), "no_such_model"));

  expect(Predicate.isTagged(failure, "PackageError")).toBe(true);
  expect(failure.message).toBe("hex: unknown model `no_such_model`; run `hex model list` for the ids");
});

test("check warns when the setting names a model Hex doesn't select or doesn't have", async () => {
  const check = (model: string) => run(hex.check!(models("parakeet_unified_en").inputs({ opencode_in_wsl: false, mcp: true, model })));

  expect(await check("parakeet_unified_en")).toEqual([]);
  expect(await check("cohere_transcribe_2")).toEqual([{ level: "warning", message: expect.stringContaining("selected model is parakeet_unified_en, not cohere_transcribe_2") }]);
  expect(await check("no_such_model")).toEqual([{ level: "warning", message: "Hex has no model no_such_model; run hex model list for the ids" }]);
});
