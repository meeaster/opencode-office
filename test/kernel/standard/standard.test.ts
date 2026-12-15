import { rejects } from "node:assert/strict";
import { expect, expectTypeOf, test } from "bun:test";
import { Effect } from "effect";
import { Cron } from "../../../packages/cron/declaration.ts";
import { MiseIntegration } from "../../../packages/mise-integration/declaration.ts";
import { Workspace } from "../../../packages/office/declaration.ts";
import { OpenCode } from "../../../packages/opencode/declaration.ts";
import { References } from "../../../packages/references/declaration.ts";
import { Secrets } from "../../../packages/secrets/declaration.ts";
import { Seeds } from "../../../packages/seeds/declaration.ts";
import { Standard } from "../../../packages/standard.ts";
import { Systemd } from "../../../packages/systemd/declaration.ts";
import { Tools } from "../../../packages/tools/declaration.ts";
import { loadSelection, Office } from "../../../sdk/selection.ts";

function select(program: Parameters<typeof Office.define>[1]) {
  return loadSelection(async () => ({ default: Office.define({ name: "studio" }, program) }));
}

test("Standard selects its packages in order and returns their decoded defaults", async () => {
  const preset = await select(Effect.gen(function* () {
    const base = yield* Standard();

    expect(base).toEqual({
      tools: { mise: { track: "release" }, sfw: { track: "release", enabled: true }, ages: {} },
      mise: {},
      opencode: { executor_app: false, plugins: [], ignore_claude_synced_skills: true, ignore_skill_folders: [] },
      office: {},
      references: { entries: [] },
      seeds: {},
      cron: {},
      systemd: {},
      secrets: { entries: [] },
    });
  }));
  const direct = await select(Effect.gen(function* () {
    yield* Tools();
    yield* MiseIntegration();
    yield* OpenCode();
    yield* Workspace();
    yield* References();
    yield* Seeds();
    yield* Cron();
    yield* Systemd();
    yield* Secrets();
  }));
  const rows = (selection: typeof preset) => selection.packages.map(({ id, input, settings }) => ({ id, input, settings }));

  expect(rows(preset)).toEqual(rows(direct));
});

test("slots take encoded inputs, snapshot them at construction and return frozen settings", async () => {
  const server = { url: "http://127.0.0.1:49374", env_commands: { TOKEN: "read-token" } };
  const options = {
    tools: { mise: { pin: "1.2.3" }, sfw: { track: "release", enabled: false }, ages: { github: "7d" } },
    opencode: { server, ignore_claude_synced_skills: false, plugins: [{ name: "sample", repo: "https://example.org/sample.git" }] },
    references: { entries: [{ name: "sample", url: "https://example.org/sample.git" }] },
    cron: { overrides: { "package.opencode.upgrade": { enabled: false } } },
    secrets: { server: "secrets/server.enc.json" },
  } satisfies Parameters<typeof Standard>[0];
  const selection = await select(Effect.gen(function* () {
    const call = Standard(options);
    server.url = "changed";
    const base = yield* call;

    expect(base.opencode.server?.url).toBe("http://127.0.0.1:49374");
    expect(Object.isFrozen(base.opencode.server?.env_commands)).toBe(true);
    expect(base.opencode.ignore_skill_folders).toEqual([]);
    expect(base.secrets.entries).toEqual([]);
    expect(base.tools).toEqual(options.tools);
  }));

  expect(Object.fromEntries(selection.packages.map(p => [p.id, p.input]))).toEqual({
    ...options, office: {}, opencode: { ...options.opencode, server: { ...server, url: "http://127.0.0.1:49374" } }, "mise-integration": {}, seeds: {}, systemd: {},
  });
});

interface JavaScriptCaller {
  standard(...args: Array<unknown>): ReturnType<typeof Standard>;
}

test("untyped callers cannot add slots, switch them off, or pass excess settings", async () => {
  const caller: JavaScriptCaller = { standard: Standard };

  for (const [args, problem] of [
    [[false], /Standard/], [[null], /Standard/], [[[]], /Standard/], [[{}, {}], /Standard/],
    [[{ typo: {} }], /slot typo/], [[{ mise: {} }], /slot mise/], [[{ seeds: {} }], /slot seeds/], [[{ systemd: {} }], /slot systemd/],
    [[{ cron: false }], /cron/], [[{ tools: null }], /tools/], [[{ office: { ignore_claude_synced_skills: false } }], /slot office/],
  ] as const) {
    await rejects(select(Effect.gen(function* () {
      yield* caller.standard(...args);
    })), problem);
  }
});

test("the preset's type exposes only configurable slots and decodes defaults", () => {
  type Options = NonNullable<Parameters<typeof Standard>[0]>;
  type ToolsInput = NonNullable<Options["tools"]>;
  type Base = Effect.Success<ReturnType<typeof Standard>>;

  expectTypeOf<keyof Options>().toEqualTypeOf<"tools" | "opencode" | "references" | "cron" | "secrets">();
  expectTypeOf<{ pin: "1.2.3"; track: "release" }>().not.toMatchTypeOf<ToolsInput["mise"]>();
  expectTypeOf<{ github: "7m" }>().not.toMatchTypeOf<ToolsInput["ages"]>();
  expectTypeOf<{ server: { listen_host: "0.0.0.0" } }>().not.toMatchTypeOf<Options["opencode"]>();
  expectTypeOf<Base["tools"]["sfw"]["enabled"]>().toEqualTypeOf<boolean>();
  expectTypeOf<Base["opencode"]["ignore_skill_folders"]>().toEqualTypeOf<ReadonlyArray<string>>();
});

test("duplicate calls identify both selection sites in either order", async () => {
  for (const directFirst of [true, false]) {
    await rejects(select(Effect.gen(function* () {
      if (directFirst) {
        yield* References();
      }
      yield* Standard();
      if (!directFirst) {
        yield* References();
      }
    })), /duplicate selection of references: (?=.*Standard\.references)(?=.*direct call)/);
  }
  await rejects(select(Effect.gen(function* () {
    yield* Standard();
    yield* Standard();
  })), /duplicate selection of tools: .*Standard\.tools.*Standard\.tools/);
});

test("an unyielded preset cannot silently omit the selection", async () => {
  await rejects(select(Effect.gen(function* () {
    yield* References();
    const forgotten = Standard();

    expect(Effect.isEffect(forgotten)).toBe(true);
  })), /Unyielded selection: Standard/);
});
