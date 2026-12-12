// Environment secrets on the compiled executable: an `env: true` office entry is set into the file
// secrets.server names, listed and checked; gathering refuses a name the server can't take; and the
// value appears nowhere but encrypted in that file.
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import { applyOfficeTools } from "../../../test/support/test-package.ts";
import { standardProgram, typedProject } from "../../../test/support/typed-project.ts";
import { recipient, sopsConfig } from "./sops.fixture.ts";

setDefaultTimeout(60_000);

const marker = "vx4j" + "r9tq";
const sentinel = `ha_${marker}-never-printed`;

/** Every file under `folder` whose bytes hold `text`. */
function holding(folder: string, text: string): Array<string> {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).map(name => join(folder, name)).filter(path => {
    const info = lstatSync(path, { throwIfNoEntry: false });

    return info?.isFile() === true && readFileSync(path).includes(text);
  });
}

test("an env: true entry is set into the server's file, listed and checked; a name the server can't take is refused when packages load; the value is nowhere else", async () => {
  using f = await typedProject();
  const identity = join(f.env.XDG_CONFIG_HOME, "sops/age/keys.txt");
  Object.assign(f.env, { EXECUTOR_PORT: "1" });
  const trace = join(f.home, "trace.jsonl");

  const office = async (status: number, args: Array<string>, stdin?: string) => {
    const child = Bun.spawn([f.exe, "--office", f.dir, ...args], { cwd: f.dir, env: { ...f.env, OFFICE_TRACE: trace }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);

    expect(code, stdout + stderr).toBe(status);
    expect(stdout + stderr).not.toContain(marker);

    return { stdout, stderr, both: stdout + stderr };
  };

  const select = (name?: string, managed = true) => {
    const entries = name ? [{ name, label: "Home Assistant path", env: true }] : [];
    const server = { url: "http://127.0.0.1:1", env_commands: { GH_TOKEN: "false" } };
    const options = managed ? { opencode: { server }, secrets: { server: "secrets/server.enc.json", entries } } : { secrets: { entries } };
    f.write("office.ts", standardProgram("", "", JSON.stringify(options)));
  };
  select("HA_PATH", false);
  f.cli(0, "sync", "--packages");
  const tools: { tools: string } = JSON.parse(readFileSync(join(f.dir, ".office/runtime/tools.json"), "utf8"));

  await applyOfficeTools(dirname(tools.tools), [], { real: true });
  sopsConfig(f.dir, recipient(identity));

  expect((await office(1, ["secrets", "set", "office", "HA_PATH"], `${sentinel}\n`)).stderr).toMatch(/secrets\.server.*nothing was stored/);
  expect(existsSync(join(f.dir, "secrets"))).toBe(false);

  select("HA_PATH");
  expect((await office(0, ["secrets", "list"])).stdout).toBe("OWNER   NAME     KIND         STATE\noffice  HA_PATH  environment  missing  office secrets set office HA_PATH\n");

  const stored = await office(0, ["secrets", "set", "office", "HA_PATH"], `${sentinel}\n`);

  expect(stored.stderr).toContain("Home Assistant path (injected into the OpenCode server's environment)");
  expect(stored.stdout).toBe("Stored in secrets/server.enc.json. Restart pending: run office up --upgrade to apply.\n");
  const decrypted = Bun.spawnSync(["sops", "decrypt", "--output-type", "json", "secrets/server.enc.json"], { cwd: f.dir, env: { ...f.env, SOPS_AGE_KEY_FILE: identity } });

  expect(JSON.parse(decrypted.stdout.toString())).toEqual({ HA_PATH: sentinel });
  expect((await office(0, ["secrets", "list", "--env"])).stdout).toBe("OWNER   NAME     KIND         STATE\noffice  HA_PATH  environment  set\n");

  // A reserved name, or one opencode.env_commands sets, fails every secrets command, naming the entry.
  select("SOPS_AGE_KEY_FILE");
  expect((await office(1, ["secrets", "set", "office", "SOPS_AGE_KEY_FILE"], `${sentinel}\n`)).stderr).toContain("secrets SOPS_AGE_KEY_FILE: env: true, but the managed OpenCode server reserves SOPS_AGE_KEY_FILE for its startup");
  select("GH_TOKEN");
  expect((await office(1, ["secrets", "set", "office", "GH_TOKEN"], `${sentinel}\n`)).stderr).toContain("secrets GH_TOKEN: env: true, but opencode.env_commands also sets GH_TOKEN; remove one");
  expect(JSON.parse(Bun.spawnSync(["sops", "decrypt", "--output-type", "json", "secrets/server.enc.json"], { cwd: f.dir, env: { ...f.env, SOPS_AGE_KEY_FILE: identity } }).stdout.toString())).toEqual({ HA_PATH: sentinel });

  select();
  f.cli(0, "sync", "--packages");
  expect((await office(1, ["check"])).both.split("\n").filter(line => /^WARN package secrets:/.test(line))).toEqual([
    "WARN package secrets: secrets/server.enc.json holds HA_PATH, which nothing declares; run: office secrets remove office HA_PATH, or declare it with env: true",
  ]);
  expect((await office(0, ["secrets", "remove", "office", "HA_PATH"])).stdout).toBe("removed office HA_PATH from secrets/server.enc.json. Restart pending: run office up --upgrade to apply.\n");

  expect(holding(f.root, marker)).toEqual([]);
  expect(readFileSync(trace, "utf8")).toContain("package.secrets.");
});
