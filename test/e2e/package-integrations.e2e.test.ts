import { expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { standardProgram, typedProject } from "../support/typed-project.ts";

const json = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
type Project = Awaited<ReturnType<typeof typedProject>>;

function copyExample(f: Project) {
  const root = "packages/local";
  cpSync(join(import.meta.dir, "../../examples/optional-integrations/packages"), join(f.dir, root), {
    recursive: true, filter: path => !path.endsWith("/package.json"),
  });
  const probe = join(f.root, "evaluated");
  for (const [id, integrations] of [
    ["review-kit", { skills: "./skills.ts" }],
    ["chatgpt-routing", { "mock-executor": "./executor.ts" }],
    ["mock-executor", {}],
  ] as const) {
    const folder = `${root}/${id}`;
    f.write(`${folder}/index.ts`, `
      import { Package } from "@office/core/sdk";
      import definition from "./office.ts";
      export default Package.declare(import.meta.url, ${JSON.stringify({ id, description: id, integrations })}, definition);
    `);
    for (const file of new Bun.Glob("*.ts").scanSync({ cwd: join(f.dir, folder) })) {
      const path = `${folder}/${file}`;
      const source = f.read(path);
      const record = Object.values(integrations).some(module => module === `./${file}`)
        ? `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(probe)}, "${id}/${file}\\n");\n` : "";
      f.write(path, record + source);
    }
  }
  return () => {
    if (!existsSync(probe)) {
      return [];
    }
    const lines = readFileSync(probe, "utf8").trim().split("\n");
    rmSync(probe);
    return lines;
  };
}

function select(f: Project, { providers = false, offer, enabled = false, app = false, gmail = "direct" }: {
  providers?: boolean; offer?: boolean; enabled?: boolean; app?: boolean; gmail?: "direct" | "executor" | "both";
} = {}) {
  f.write("office.ts", standardProgram(`
    import Review from "./packages/local/review-kit/index.ts";
    import Routing from "./packages/local/chatgpt-routing/index.ts";
    ${providers ? 'import { Skills } from "@office/core/skills"; import Executor from "./packages/local/mock-executor/index.ts";' : ""}
  `, `
    yield* Review(${JSON.stringify({ skills: offer })});
    yield* Routing(${JSON.stringify({ routes: { gmail }, executor: { app } })});
    ${providers ? `yield* Skills({ enabled: ${JSON.stringify(enabled ? ["review-checklist"] : [])} }); yield* Executor();` : ""}
  `));
}

function runtime(f: Project) {
  const result = Bun.spawnSync([process.execPath, "--no-install", ".office/packages/chatgpt-routing/runtime.ts"], { cwd: f.dir, env: f.env });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return json(result.stdout.toString());
}

const adapters = new Set(["review-kit/skills.ts", "chatgpt-routing/executor.ts"]);
const both = ["gmail", "calendar"];
const enabled = { providers: true, enabled: true, app: true };
const withdrawn = { providers: true, offer: false };
const direct = (f: Project) => json(f.cli(0, "chatgpt-routing", "direct"));
const apps = (f: Project) => json(f.cli(0, "mock-executor", "apps"));

test("selected adapters run even without contributions; an enabled skill is withdrawn only with its offer", async () => {
  using f = await typedProject();
  const evaluated = copyExample(f);
  const folder = join(f.dir, ".agents/skills/review-checklist");
  const skill = f.read("packages/local/review-kit/skills/review-checklist/SKILL.md");

  select(f, withdrawn);
  f.cli(0, "sync", "--packages");
  expect(apps(f)).toEqual([]);
  expect(f.cli(0, "skills", "list")).not.toContain("review-checklist");
  expect(new Set(evaluated())).toEqual(adapters);

  select(f, enabled);
  f.cli(0, "sync", "--packages");
  expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe(skill);
  expect(f.cli(0, "skills", "list")).toMatch(/review-checklist +package review-kit +enabled/);
  expect(new Set(evaluated())).toEqual(adapters);

  select(f, { ...withdrawn, enabled: true });
  expect(f.cli(1, "sync", "--packages")).toContain("skill review-checklist is enabled, but no source offers it");
  expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe(skill);
  select(f, withdrawn);
  f.cli(0, "sync", "--packages");
  expect(lstatSync(folder, { throwIfNoEntry: false })).toBeUndefined();
  expect(apps(f)).toEqual([]);
}, 45_000);

test("live registry commands follow direct, executor and both routes; the runtime reads the last sync", async () => {
  using f = await typedProject();
  copyExample(f);
  const app = { owner: "chatgpt-routing", namespace: "chatgpt-routing", app: "chatgpt" };
  const withTools = [{ ...app, tools: [{ name: "gmail.search", readOnly: true }] }];

  select(f, enabled);
  f.cli(0, "sync", "--packages");
  expect(apps(f)).toEqual([{ ...app, tools: [] }]);
  expect(direct(f)).toEqual(both);

  select(f, { ...enabled, gmail: "executor" });
  expect(apps(f)).toEqual(withTools);
  expect(direct(f)).toEqual(["calendar"]);
  expect(runtime(f)).toEqual({ direct: both, app: "chatgpt" });
  f.cli(0, "sync", "--packages");
  expect(runtime(f)).toEqual({ direct: ["calendar"], app: "chatgpt" });

  select(f, { ...enabled, gmail: "both" });
  expect(apps(f)).toEqual(withTools);
  expect(direct(f)).toEqual(both);
}, 45_000);

test("broken providers fail selection; stale deliveries cannot activate adapters after deselection", async () => {
  using f = await typedProject();
  const evaluated = copyExample(f);
  const stale = join(f.dir, ".office/packages/mock-executor");
  select(f, withdrawn);
  f.cli(0, "sync", "--packages");
  expect(new Set(evaluated())).toEqual(adapters);

  const definition = "packages/local/mock-executor/office.ts";
  const healthy = f.read(definition);
  f.write(definition, `throw new Error("mock-executor on import");\n${healthy}`);
  expect(f.cli(1, "chatgpt-routing", "direct")).toContain("mock-executor on import");
  expect(evaluated()).toEqual([]);
  f.write(definition, healthy);

  const missing = "executor.app needs package mock-executor, which office.ts doesn't select";
  select(f, { app: true });
  expect(f.cli(1, "chatgpt-routing", "direct")).toContain(missing);
  select(f, { offer: true });
  expect(f.cli(1, "review-kit", "show")).toContain("skills: true needs package skills, which office.ts doesn't select");
  expect(evaluated()).toEqual([]);

  select(f);
  expect(existsSync(stale)).toBe(true);
  expect(f.cli(0, "review-kit", "show")).toContain("Review checklist");
  expect(direct(f)).toEqual(both);
  expect(evaluated()).toEqual([]);
  f.cli(0, "sync", "--packages");
  expect(existsSync(stale)).toBe(false);
  expect(direct(f)).toEqual(both);
  expect(runtime(f)).toEqual({ direct: both, app: null });
  select(f, { app: true });
  expect(f.cli(1, "chatgpt-routing", "direct")).toContain(missing);
  expect(f.cli(1, "sync", "--packages")).toContain(missing);
  expect(evaluated()).toEqual([]);
}, 45_000);
