import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigProvider, Effect, Schema } from "effect";
import { run } from "../../../test/support/effect.ts";
import { loadOffice } from "../../office.ts";
import { OfficeConfig } from "../../schema.ts";
import { toolPath } from "../../tool.ts";
import { recordPath } from "../record.ts";
import { stageGeneratedReader } from "../scripts.ts";
import { packageDigest } from "../stage.ts";

let sandbox: string;
beforeEach(() => { sandbox = mkdtempSync(join(tmpdir(), "reader-inputs-")); });
afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

async function fixture(source: string) {
  const root = join(sandbox, "office");
  const delivered = join(root, ".office/packages/secrets");
  const isolated = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(
    ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { HOME: sandbox, XDG_STATE_HOME: join(sandbox, "state") } }),
  ));
  const office = await run(loadOffice(root, Schema.decodeUnknownSync(OfficeConfig)({ name: "studio" })));
  const stage = async () => {
    const folder = mkdtempSync(join(sandbox, "candidate-"));
    await run(isolated(stageGeneratedReader(office, [], source, folder)));
    return folder;
  };
  const first = await stage();
  mkdirSync(dirname(delivered), { recursive: true });
  renameSync(first, delivered);
  const record = await run(isolated(recordPath(root)));
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ root, phase: "complete", deliveries: { secrets: await run(packageDigest(delivered)) } }), { mode: 0o600 });
  return { delivered, stage, office };
}

const script = (dir: string) => readFileSync(join(dir, "generated.js"), "utf8");

test("a no-op sync reuses the real reader without compiling, but edited delivery bytes cannot be promoted", async () => {
  const { delivered, stage } = await fixture(toolPath("packages/secrets"));
  const original = script(delivered);
  const build = spyOn(Bun, "build");
  try {
    expect(script(await stage())).toBe(original);
    expect(build).not.toHaveBeenCalled();
    writeFileSync(join(delivered, "generated.js"), "edited");
    expect(script(await stage())).toBe(original);
    expect(build).toHaveBeenCalledTimes(1);
  } finally {
    build.mockRestore();
  }
});

test("changing a transitive input or package exports invalidates the reader even with the entry untouched", async () => {
  const source = join(sandbox, "source");
  const dependency = join(source, "node_modules/reader");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(source, "generated-helper.ts"), 'import "reader";');
  const select = (file: string) => writeFileSync(join(dependency, "package.json"), JSON.stringify({ exports: `./${file}.js` }));
  const write = (name: string, value: string) => writeFileSync(join(dependency, `${name}.js`), `console.log("${value}")`);
  write("a", "original");
  write("b", "replacement");
  select("a");
  const { stage, office } = await fixture(source);
  write("a", "changed");
  expect(script(await stage())).toContain("changed");
  write("a", "original");
  select("b");
  // Bun caches package exports for the process lifetime. Each sync starts a new worker.
  const folder = mkdtempSync(join(sandbox, "candidate-"));
  const child = Bun.spawnSync([process.execPath, "--no-install", "--no-env-file", "-e", `
    import { stageGeneratedReader } from "./src/typed-publication/scripts.ts";
    import { run } from "./test/support/effect.ts";
    await run(stageGeneratedReader(${JSON.stringify(office)}, [], ${JSON.stringify(source)}, ${JSON.stringify(folder)}));
  `], { cwd: toolPath("."), env: { HOME: sandbox, XDG_STATE_HOME: join(sandbox, "state") } });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(script(folder)).toContain("replacement");
});
