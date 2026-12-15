import { workspaceSource } from "../../../test/support/package-source.ts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { desktop } from "@office/core/desktop/handles";
import { parseEntries } from "../../../src/gather.ts";
import { run } from "../../../test/support/effect.ts";
import { registryProviders } from "../../../test/support/registries.fixture.ts";
import { eventHub } from "../events.ts";
import { prepare } from "../server.ts";
import { Settings } from "../settings.ts";

test("each package can supply one crate and one API", () => {
  const additions = [
    { id: desktop.pages.id, value: { directory: "desktop/ui" } },
    { id: desktop.apis.id, value: { handle: () => Effect.succeed(Response.json({})) } },
  ];
  const contribution = (name: string, twice = false) => ({
    name, namespace: name, settings: {}, source: workspaceSource(name), folder: name, root: name,
    registered: { additions: twice ? [...additions, ...additions] : additions, registries: registryProviders(desktop.pages, desktop.apis) },
  });

  expect(parseEntries([contribution("one"), contribution("two")]).problems).toEqual([]);
  const duplicates = parseEntries([contribution("one", true)]).problems.map(problem => problem.message);

  expect(duplicates).toEqual([expect.stringContaining("desktop.pages"), expect.stringContaining("desktop.apis")]);
});

test("rebuilding keeps the serving process's token and updates the endpoint", () => run(Effect.scoped(Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const machineData = yield* fs.makeTempDirectoryScoped();
  const file = join(machineData, "connection.json");
  const inputs = {
    machineData, office: { name: "demo", dir: machineData, launcher: "office" }, entries: () => [],
    settings: Schema.decodeSync(Settings)({}),
  };

  yield* prepare(inputs);
  const first = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ token: Schema.NonEmptyString, port: Schema.Int })))(yield* fs.readFileString(file));
  expect(first.port).toBe(47_831);
  yield* prepare({ ...inputs, settings: { port: 47_832, system_llvm: false } });
  expect(JSON.parse(yield* fs.readFileString(file))).toEqual({ token: first.token, port: 47_832, office: "demo" });
}))));

test("one source serves all listeners, collapses overflow to a snapshot and closes with the server", async () => {
  let started = 0;
  let closed = 0;
  await run(Effect.scoped(Effect.gen(function* () {
    const office = { name: "demo", dir: ".", launcher: "office" };
    let publish!: (key: string) => void;
    const connect = yield* eventHub(office, new Map([["demo", ({ invalidate }) => Effect.gen(function* () {
      started++;
      publish = invalidate;
      yield* Effect.addFinalizer(() => Effect.sync(() => { closed++; }));
      return yield* Effect.never;
    })]]));
    const listener = new AbortController();
    const first = connect(listener.signal);
    const second = connect(new AbortController().signal).body!.getReader();
    yield* Effect.promise(() => first.body!.cancel());
    for (let i = 0; i < 100; i++) {
      publish(String(i));
    }
    yield* Effect.promise(() => second.read());
    const change = yield* Effect.promise(() => second.read());
    expect(new TextDecoder().decode(change.value)).toBe('data: {"owner":"demo","keys":[]}\n\n');
    expect(started).toBe(1);
    expect(closed).toBe(0);
  })));
  expect(closed).toBe(1);
});
