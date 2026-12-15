import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject, disabled } from "../../../test/e2e/lifecycle-project.fixture.ts";
import { installServer, serverOrigin } from "./server.fixture.ts";
import { parseDocument } from "yaml";

export async function upgradeFixture(policy: "hold" | "restart" = "restart", firewall = true) {
  const f = await lifecycleProject(false, false, firewall);
  const origin = await serverOrigin();
  const sfw = join(f.env.XDG_DATA_HOME, "office/host-tools/bin/sfw");
  const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "Socket Firewall Free, version 1.17.0"; exit; fi
if [ "$1" = "opencode" ]; then echo screened >> "$HOME/updates"; fi
exec "$@"
`;
  const digest = "sha256:" + new Bun.CryptoHasher("sha256").update(script).digest("hex");
  const lock = parseDocument(f.read("office.lock"));
  lock.setIn(["sfw", "version"], "1.17.0");
  lock.setIn(["sfw", "digest"], digest);
  for (const platform of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
    lock.setIn(["sfw", "platforms", platform], digest);
  }
  f.write("office.lock", lock.toString());
  f.write("../data/office/host-tools/bin/sfw", script, 0o755);
  f.pkg("other", '{setup: ctx => systemd.userUnits.add(ctx, { id: "worker", file: "worker.service" })}', 'import { systemd } from "@office/core/systemd/handles";');
  f.write("packages/local/other/worker.service", "[Service]\nExecStart=/bin/true\n[Install]\nWantedBy=default.target\n");
  f.select(["other"], { options: { opencode: { server: { url: origin, after_upgrade: policy } }, cron: { overrides: { ...disabled, "package.opencode.upgrade": { enabled: true } } } } });
  f.consent();
  const server = installServer(f, origin, true);
  const result = async (...args: Array<string>) => {
    const child = Bun.spawn([f.exe, "--office", f.dir, ...(args.length ? args : ["applied", "command", "opencode", "upgrade"])], {
      cwd: f.dir, env: { ...f.env, NO_PROXY: "*", PROVIDER_FIXTURE: "private" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, error };
  };
  try {
    f.sync();
    f.cli(0, "up");
  } catch (error) {
    server.stop();
    f[Symbol.dispose]();
    throw error;
  }
  return { ...f, ...server, sfw, result,
    set: (key: string, value = "") => writeFileSync(join(f.home, key), value),
    pid: () => Number(readFileSync(server.marker, "utf8")),
    updates: () => existsSync(join(f.home, "updates")) ? readFileSync(join(f.home, "updates"), "utf8").trim().split("\n") : [],
    [Symbol.dispose]() { server.stop(); f[Symbol.dispose](); },
  };
}
