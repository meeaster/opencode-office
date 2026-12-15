import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import manifest from "../../package.json";
import { installer, typedProject } from "../support/typed-project.ts";
import { projectRegistry } from "../support/typed-registry.ts";

test("an empty office runs its whole lifecycle without claiming the host", async () => {
  using f = await typedProject({ withInstaller: true });
  f.write("office.ts", `
import { Effect } from "effect";
import { Office } from "@office/core";
export default Office.define({ name: "notes" }, Effect.void);
`);
  const { typescript, "@types/bun": bun } = manifest.devDependencies;
  f.write("package.json", JSON.stringify({ ...JSON.parse(f.read("package.json")), devDependencies: { typescript, "@types/bun": bun } }));
  rmSync(join(f.dir, ".opencode"), { recursive: true });
  rmSync(join(f.dir, "tsconfig.plugins.json"));
  rmSync(join(f.dir, "office.lock"));
  f.write(".gitignore", "/node_modules/\n");

  const registry = projectRegistry(f.root, true);
  try {
    installer(f.root, f.env, registry.url.origin, false);
    const child = Bun.spawn([f.exe, "--office", f.dir, "install", "--resolve"], { cwd: f.dir, env: f.env, stdout: "ignore", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited, stderr).toBe(0);
  } finally {
    await registry.stop(true);
  }

  rmSync(join(f.dir, "mise.toml"));
  const attempted = join(f.root, "host-calls");
  for (const name of ["age", "age-keygen", "sops", "docker", "systemctl", "systemd-run"]) {
    writeFileSync(join(f.bin, name), `#!/bin/sh\necho ${name} >> '${attempted}'\nexit 1\n`, { mode: 0o755 });
  }
  f.cli(0, "typecheck");
  f.cli(0, "plan");
  expect(JSON.parse(f.read(".office/runtime/desired.json")).packages).toEqual([]);
  // An unselected runtime does not inspect or repair its old receipts.
  f.write(".office/opencode/copies.json", "left by another selection");
  f.cli(0, "sync");
  f.cli(0, "setup");
  expect(existsSync(f.env.OFFICE_MACHINE_RECORD)).toBe(false);

  const other = JSON.stringify({ office: { name: "other", dir: join(f.root, "other") }, consented: "today", files: [] });
  mkdirSync(f.env.OFFICE_MACHINE_DIR, { recursive: true });
  writeFileSync(f.env.OFFICE_MACHINE_RECORD, other);
  f.cli(0, "sync");
  const setup = f.cli(0, "setup", "--manage-machine", "--install-deps", "--generate-age-key");
  expect(setup).toContain("--manage-machine skipped");
  expect(setup).toContain("--generate-age-key skipped");
  const miseCalls = join(f.root, "mise-calls");
  writeFileSync(join(f.env.XDG_DATA_HOME, "office/host-tools/bin/mise"), `#!/bin/sh
echo "$PWD:$*" >> '${miseCalls}'
if [ "$1" = "--version" ]; then echo 2026.10.0; fi
`, { mode: 0o755 });
  f.cli(0, "up");
  writeFileSync(join(f.bin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const checked = f.cli(0, "check");
  expect(checked).toContain(`Claude Code is on PATH (${join(f.bin, "claude")})`);
  expect(checked).not.toMatch(/WARN|FAIL/);
  expect(existsSync(join(f.env.XDG_STATE_HOME, "office/compose"))).toBe(false);
  expect(existsSync(f.env.OFFICE_SYSTEMD_USER_DIR)).toBe(false);
  expect(f.read(".office/opencode/copies.json")).toBe("left by another selection");
  expect(existsSync(join(f.dir, ".opencode"))).toBe(false);
  expect(existsSync(join(f.dir, ".sops.yaml"))).toBe(false);
  expect(existsSync(miseCalls)).toBe(false);
  f.write("mise.toml", "[tools]\n");
  f.cli(0, "up");
  const calls = readFileSync(miseCalls, "utf8").split("\n");
  expect(calls.some(call => call.endsWith(`:trust --quiet ${f.dir}/mise.toml`))).toBe(true);
  expect(calls.filter(call => call.endsWith(":install --quiet"))).toEqual([`${f.dir}:install --quiet`]);
  f.cli(0, "down");
  expect(readFileSync(f.env.OFFICE_MACHINE_RECORD, "utf8")).toBe(other);
  expect(existsSync(attempted) ? readFileSync(attempted, "utf8") : "").toBe("");
}, 60_000);
