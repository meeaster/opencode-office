import { expect, test } from "bun:test";
import { declarations } from "../../../test/kernel/loader/definitions/declarations.fixture.ts";
import { parseEntries, readEntries } from "../../../src/gather.ts";
import { failureOf } from "../../../test/support/effect.ts";
import { writeUnit } from "../../../test/support/typed-unit.ts";
import { environment } from "../handles.ts";

test("environment consumers see the office and package names even before a file is configured", async () => {
  using project = declarations();
  project.pkg("notes", '{ setup: ctx => secrets.add(ctx, { name: "NOTES_HOST", label: "Host", env: true }) }', 'import { secrets } from "@office/core/secrets/handles";');
  for (const server of [undefined, "secrets/server.enc.json"]) {
    writeUnit(project.dir, {
      packages: ["notes"],
      standard: {
        opencode: { server: { url: "http://localhost:4096" } },
        secrets: { server, entries: [{ name: "NOTES_HOST", label: "Host", env: true }, { name: "HOST_KEY", label: "Key", env: true }, { name: "OTHER", label: "Other" }] },
      },
    });
    const { setUp, failures } = await project.register();
    expect(failures).toEqual([]);
    const { entries, problems } = parseEntries(setUp);
    expect(problems).toEqual([]);
    expect(environment(registry => readEntries(entries, registry))).toEqual({ file: server, names: ["NOTES_HOST", "HOST_KEY"] });
  }
});

test("a second contribution cannot shadow the office environment settings", async () => {
  using project = declarations();
  project.pkg("notes", '{ setup: ctx => ctx.add({ id: "secrets.office-environment", schema: Schema.Unknown }, { names: [] }) }');
  writeUnit(project.dir, { packages: ["notes"] });
  expect((await failureOf(project.gather)).message).toContain("secrets.office-environment office claimed by both");
});

test("Executor and Secrets cannot claim the same normalized store", async () => {
  using project = declarations();
  writeUnit(project.dir, {
    standard: { secrets: { server: "secrets/login.enc.json" }, opencode: { server: { url: "http://localhost:4096" } } },
    program: 'yield* Office.Executor({ owner_store: "./secrets/other/../login.enc.json" });',
  });
  const { message } = await failureOf(project.gather);
  expect(message).toContain("secrets.stores");
  expect(message).toContain("secrets/login.enc.json");
  expect(message).toContain("executor");
});
