// Environment secrets on the compiled executable: an `env: true` office entry is set into the file
// secrets.server names, listed and checked; gathering refuses a name the server can't take; and the
// value appears nowhere but encrypted in that file.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { applyOfficeTools } from "../../../test/support/test-package.ts";
import { definitionFixture } from "../../../test/support/package-definition.fixture.ts";
import { recipient, sopsConfig } from "./sops.fixture.ts";

const { exe, root, fixture } = definitionFixture({ second: false });

const marker = "vx4jr9tq";
const sentinel = `ha_${marker}-never-printed`;

/** Every file under `folder` whose bytes hold `text`. */
function holding(folder: string, text: string): Array<string> {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).map(name => join(folder, name)).filter(path => {
    const info = statSync(path, { throwIfNoEntry: false });

    return info?.isFile() === true && readFileSync(path).includes(text);
  });
}

const entry = (name: string) => `  - name: secrets\n    settings:\n      entries:\n        - { name: ${name}, label: Home Assistant path, env: true }\n`;

test("an env: true entry is set into the server's file, listed and checked; a name the server can't take is refused when packages load; the value is nowhere else", async () => {
  const f = fixture("environment");
  const identity = join(f.home, ".config/sops/age/keys.txt");
  const trace = join(f.home, "trace.jsonl");
  const config = join(f.dir, "office.yaml");

  const office = async (status: number | undefined, args: Array<string>, stdin?: string) => {
    const child = Bun.spawn([exe, "--office", f.dir, ...args], { cwd: f.dir, env: { ...f.env, OFFICE_TRACE: trace }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);

    if (status !== undefined) {
      expect(code, stdout + stderr).toBe(status);
    }
    expect(stdout + stderr).not.toContain(marker);

    return { stdout, stderr, both: stdout + stderr };
  };

  f.select(entry("HA_PATH"));
  f.cli(0, "sync", "--packages");
  const tools: { tools: string } = JSON.parse(readFileSync(join(f.dir, ".office/runtime/tools.json"), "utf8"));

  await applyOfficeTools(dirname(tools.tools), [], { real: true });
  sopsConfig(f.dir, recipient(identity));

  // Unmanaged, office.yaml can't name a server file: there is nowhere to keep it.
  expect((await office(1, ["secrets", "set", "office", "HA_PATH"], `${sentinel}\n`)).stderr).toContain("office.yaml names no secrets.server file, so an environment secret has nowhere to go: add secrets.server: secrets/server.enc.json under secrets: (it needs opencode.managed: true); nothing was stored");
  expect(existsSync(join(f.dir, "secrets"))).toBe(false);

  const unmanaged = readFileSync(config, "utf8");
  const managed = (entries: string) => writeFileSync(config, unmanaged.replace(/^opencode:\n {2}mode: host\n/m, "opencode:\n  mode: host\n  managed: true\n  env_commands:\n    GH_TOKEN: gh auth token\n").replace(entry("HA_PATH"), entries) + "secrets:\n  server: secrets/server.enc.json\n");

  managed(entry("HA_PATH"));
  expect((await office(0, ["secrets", "list"])).stdout).toBe("OWNER   NAME     KIND         STATE\noffice  HA_PATH  environment  missing  office secrets set office HA_PATH\n");

  const stored = await office(0, ["secrets", "set", "office", "HA_PATH"], `${sentinel}\n`);

  expect(stored.stderr).toContain("Home Assistant path (injected into the OpenCode server's environment)");
  expect(stored.stdout).toBe("Stored in secrets/server.enc.json. Restart pending: run office up --upgrade to apply.\n");
  const decrypted = Bun.spawnSync(["sops", "decrypt", "--output-type", "json", "secrets/server.enc.json"], { cwd: f.dir, env: { ...process.env, SOPS_AGE_KEY_FILE: identity } });

  expect(JSON.parse(decrypted.stdout.toString())).toEqual({ HA_PATH: sentinel });
  expect((await office(0, ["secrets", "list", "--env"])).stdout).toBe("OWNER   NAME     KIND         STATE\noffice  HA_PATH  environment  set\n");

  // A reserved name, or one opencode.env_commands sets, fails every secrets command, naming the entry.
  managed(entry("SOPS_AGE_KEY_FILE"));
  expect((await office(1, ["secrets", "set", "office", "SOPS_AGE_KEY_FILE"], `${sentinel}\n`)).stderr).toContain("secrets SOPS_AGE_KEY_FILE: env: true, but the managed OpenCode server reserves SOPS_AGE_KEY_FILE for its startup");
  managed(entry("GH_TOKEN"));
  expect((await office(1, ["secrets", "set", "office", "GH_TOKEN"], `${sentinel}\n`)).stderr).toContain("secrets GH_TOKEN: env: true, but opencode.env_commands also sets GH_TOKEN; remove one");
  expect(JSON.parse(Bun.spawnSync(["sops", "decrypt", "--output-type", "json", "secrets/server.enc.json"], { cwd: f.dir, env: { ...process.env, SOPS_AGE_KEY_FILE: identity } }).stdout.toString())).toEqual({ HA_PATH: sentinel });

  // The office no longer declares HA_PATH: check names it for removal. Office.yaml changed without
  // a sync, so check also fails the unpublished settings, which isn't this test's.
  managed("");
  expect((await office(undefined, ["check"])).both.split("\n").filter(line => /^WARN package secrets:/.test(line))).toEqual([
    "WARN package secrets: secrets/server.enc.json holds HA_PATH, which nothing declares; run: office secrets remove office HA_PATH, or declare it with env: true",
  ]);
  expect((await office(0, ["secrets", "remove", "office", "HA_PATH"])).stdout).toBe("removed office HA_PATH from secrets/server.enc.json. Restart pending: run office up --upgrade to apply.\n");

  expect(holding(root, marker)).toEqual([]);
  expect(readFileSync(trace, "utf8")).toContain("package.secrets.");
});
