import { expect, test } from "bun:test";
import { join } from "node:path";
import { Effect, FileSystem, Schema } from "effect";
import { desktop } from "@office/desktop";
import { parseEntries } from "../../../src/gather.ts";
import { run } from "../../../test/support/effect.ts";
import { registryProviders } from "../../../test/support/registries.fixture.ts";
import { prepare } from "../server.ts";
import { Settings } from "../settings.ts";

test("each package can supply one crate and one API", () => {
  const additions = [
    { id: desktop.pages.id, value: { directory: "desktop/ui" } },
    { id: desktop.apis.id, value: { handle: () => Effect.succeed(Response.json({})) } },
  ];
  const contribution = (name: string, twice = false) => ({
    name, namespace: name, settings: {}, folder: name, root: name,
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
  yield* prepare({ ...inputs, settings: { port: 47_832 } });
  expect(JSON.parse(yield* fs.readFileString(file))).toEqual({ token: first.token, port: 47_832, office: "demo" });
}))));
