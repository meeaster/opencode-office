import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installServer, serverOrigin, unit } from "./server.fixture.ts";
import { recipient, sopsConfig } from "../../secrets/test/sops.fixture.ts";
import { lifecycleProject } from "../../../test/e2e/lifecycle-project.fixture.ts";

test("up launches the native server, verifies its registration and holds a changed definition while the same binary serves; down removes the unit", async () => {
  using f = await lifecycleProject(false, true);
  f.env.XDG_CONFIG_HOME = join(f.home, ".config");
  const origin = await serverOrigin();
  const path = join(f.units, unit);
  const select = (command: string) => f.select([], { options: { secrets: { server: "secrets/env.enc.json", entries: [{ name: "CHECK_SECRET", label: "Test", env: true }] }, opencode: { server: { url: origin, env_commands: { CHECK_TOKEN: command } } } } });
  select("printf ' verified '");
  f.consent();
  const { marker, stop } = installServer(f, origin);
  try {
    sopsConfig(f.dir, recipient(join(f.env.XDG_CONFIG_HOME, "sops/age/keys.txt")));
    f.sync();
    const stored = Bun.spawnSync([f.exe, "secrets", "set", "office", "CHECK_SECRET"], {
      cwd: f.dir, env: f.env, stdin: new TextEncoder().encode("fixture-value\n"),
    });
    expect(stored.exitCode, stored.stderr.toString()).toBe(0);
    expect(f.cli(0, "up")).toContain(unit + ": started with its new definition, ready as PID");
    const check = () => {
      const checked = f.invoke("check");
      const output = checked.stdout + checked.stderr;
      expect(checked.status, output).toBe(0);
      return output;
    };
    expect(check()).toMatch(/pkg-opencode\.server\.service.*active and ready as PID/);
    expect(JSON.parse(f.cli(0, "status", "--json")).running).toContain(unit);
    const pid = readFileSync(marker, "utf8").trim();
    select("printf verified");
    f.sync();
    expect(f.cli(0, "up")).toContain(`its definition changed while it runs as PID ${pid}; office up --upgrade applies them`);
    expect(check()).toMatch(/pkg-opencode\.server\.service.*definition changed.*office up --upgrade applies them/);
    f.cli(0, "down");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path)).toBe(false);
    writeFileSync(join(f.dir, "secrets/env.enc.json"), "damaged ciphertext");
    const rejected = f.invoke("up");
    expect(rejected.status).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain("secrets/env.enc.json");
    expect(existsSync(marker)).toBe(false);
  } finally {
    stop();
  }
}, 60_000);
