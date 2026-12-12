import { expect, test } from "bun:test";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { packageProject, read, write } from "../support/package-project.ts";
import { notes, snapshotPath } from "./applied-settings.fixture.ts";

test("office settings get reads one package's applied settings from --office alone, whatever the folder, definitions and office.ts", async () => {
  using o = await packageProject();
  const { dir, env, exe, root, cli, select } = o;
  const probe = o.path("evaluated");
  const nested = join(dir, "repos/work/nested");

  o.declare("notes", notes);
  select([["notes", { count: 1 }]]);
  cli(0, "sync", "--packages");
  write(join(nested, snapshotPath), JSON.stringify({ packages: { notes: { count: 2 } } }));
  // The working folder has its own settings; only --office chooses the snapshot.
  write(join(nested, "office.ts"), read(join(dir, "office.ts")));

  const get = (cwd: string, ...args: Array<string>) => {
    const result = Bun.spawnSync([exe, "settings", "get", ...args], { cwd, env });

    return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };

  const expected = { status: 0, stdout: `${JSON.stringify({ count: 1, fail: false, label: "notes" }, null, 2)}\n`, stderr: "" };
  expect(get(nested, "notes", "--office", dir)).toEqual(expected);
  expect(JSON.parse(get(nested, "notes", "--office", nested).stdout).count).toBe(2);

  // No package is loaded, office.ts isn't parsed and discovery isn't repaired.
  o.write("packages/local/notes/index.ts", 'throw new Error("unloadable");');
  o.write("office.ts", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(probe)}, "ran"); throw new Error("unloadable");`);
  rmSync(join(dir, ".office/packages"), { recursive: true });
  expect(get(root, "notes", `--office=${dir}`)).toEqual(expected);
  expect(existsSync(probe)).toBe(false);
  expect(lstatSync(join(dir, ".office/packages"), { throwIfNoEntry: false })).toBeUndefined();

  const failed = (result: ReturnType<typeof get>, message: string) => {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(message);
  };

  failed(get(root, "absent", "--office", dir), "has no settings for package absent");
  expect(get(dir, "notes")).toEqual(expected);

  o.write("package.json", "{");
  // The established leading form, with a space or =, reads the same way, before any discovery.
  for (const leading of [["--office", dir], [`--office=${dir}`]]) {
    const result = Bun.spawnSync([exe, ...leading, "settings", "get", "notes"], { cwd: nested, env });

    expect({ status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual(expected);
  }

  expect(existsSync(probe)).toBe(false);
  expect(lstatSync(join(dir, ".office/packages"), { throwIfNoEntry: false })).toBeUndefined();

  // A malformed file is named, without quoting another package's bytes.
  write(join(dir, snapshotPath), '{"packages": {"other": {"token": "sentinel-bytes"}, "notes": {,}}}');
  const malformed = get(root, "notes", "--office", dir);
  failed(malformed, `${join(dir, snapshotPath)} is malformed: it isn't JSON`);
  expect(malformed.stderr).not.toContain("sentinel-bytes");
  rmSync(join(dir, snapshotPath));
  failed(get(root, "notes", "--office", dir), `no applied settings at ${join(dir, snapshotPath)}`);
}, 60_000);
