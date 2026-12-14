import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Result, Schema } from "effect";

import type { DesiredProject } from "../../../desired.ts";
import { EffectSettings, parseManifest } from "../../../loader/sources/manifest-schema.ts";
import { preparePackageServices, serviceStatus } from "../package-services.ts";
import { appliedSpawns, planServices } from "../services.ts";
import { capturingLog, run } from "../../../../test/support/effect.ts";
import { readUnit, unitPackage, writeUnit } from "../../../../test/support/typed-unit.ts";

let dir: string;
let cache: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-services-setting-"));
  cache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = join(dir, "cache");
});

afterEach(() => {
  if (cache === undefined) {
    delete process.env.XDG_CACHE_HOME;
  } else {
    process.env.XDG_CACHE_HOME = cache;
  }

  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const definition = (servicesSetting: string) => parseManifest("box", {
  servicesSetting,
  settings: new EffectSettings(Schema.Struct({ on: Schema.Boolean, port: Schema.Int })),
});

test("servicesSetting must name a boolean setting the package declares", () => {
  expect(Result.isSuccess(definition("on"))).toBe(true);
  expect(definition("port")).toEqual(Result.fail(["servicesSetting: port must be a boolean setting the package declares"]));
  expect(definition("missing")).toEqual(Result.fail(["servicesSetting: missing must be a boolean setting the package declares"]));
});

test("a package's services setting turned off stops its services at once, even with a change waiting for --upgrade", () => {
  const listed = new Set(["box"]);

  expect(planServices(new Map([["box", undefined]]), new Map([["box", "a"]]), listed, false, new Set(["box"]))).toEqual({ apply: [{ name: "box", from: "a", to: undefined }], pending: [] });
  // Off and never applied: nothing to do.
  expect(planServices(new Map([["box", undefined]]), new Map(), listed, false, new Set(["box"]))).toEqual({ apply: [], pending: [] });
});

const box = ({ gather }: Pick<DesiredProject, "gather">) => gather.packages.find(item => item.entry.name === "box")!;

const apply = ({ office, gather }: Pick<DesiredProject, "office" | "gather">, lines: Array<string>) =>
  run(capturingLog(preparePackageServices(office, false, gather).pipe(Effect.flatMap(services => services.apply)), lines));

test("with its services setting on a package's compose file counts; off, it is a package without one, also after it was on", async () => {
  const office = join(dir, "office");
  const state = join(dir, "state/packages/box");
  const select = (on?: boolean) => writeUnit(office, { packages: [on === undefined ? "box" : { name: "box", settings: { on } }] });

  unitPackage(office, "box", `{
    servicesSetting: "on",
    spawns: { label: "box_namespace=office-\${OFFICE_NAME}-box" },
    settings: Schema.Struct({ on: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))) }),
  }`);
  write(join(office, "packages/box/compose.yaml"), "services:\n  box:\n    image: busybox\nvolumes:\n  box-data:\n");

  // Off by default: no services, and check names none.
  select();
  const off = await readUnit(office);
  await apply(off, []);
  expect(existsSync(state)).toBe(false);
  expect(await run(serviceStatus(off.office, box(off)))).toEqual({ services: [], problems: [], pending: false });

  select(true);
  const on = await readUnit(office);
  const started: Array<string> = [];
  await apply(on, started);
  expect(started).toContain("office: applied package box's compose.yaml");
  expect(readFileSync(join(state, "compose.yaml"), "utf8")).toContain("box-data");
  expect(existsSync(join(state, "include.yaml"))).toBe(true);
  expect(await run(appliedSpawns(on.office))).toEqual(new Map([["box", "box_namespace=office-t-box"]]));
  expect((await run(serviceStatus(on.office, box(on)))).services).toEqual(["box"]);

  // Turned off again: its services stop without --upgrade and its label is dropped for the sweep.
  select(false);
  const again = await readUnit(office);
  expect(await run(serviceStatus(again.office, box(again)))).toEqual({ services: [], problems: [], pending: false });
  const stopped: Array<string> = [];
  const dropped = await apply(again, stopped);
  expect(stopped).toContain("office: package box's setting on is off, so its services stop; their volumes stay");
  expect(dropped).toEqual(["box_namespace=office-t-box"]);
  expect(existsSync(state)).toBe(false);
});