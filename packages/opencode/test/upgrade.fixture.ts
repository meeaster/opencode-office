import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject, installFirewall } from "../../../test/e2e/lifecycle-project.fixture.ts";
import { installServer, serverOrigin } from "./server.fixture.ts";

export async function upgradeFixture(policy: "hold" | "restart" = "restart", firewall = true) {
  const f = await lifecycleProject(false, false, firewall);
  const origin = await serverOrigin();
  const sfw = installFirewall(f);
  f.pkg("other", '{setup: ctx => systemd.userUnits.add(ctx, { id: "worker", file: "worker.service" })}', 'import { systemd } from "@office/core/systemd/handles";');
  f.write("packages/local/other/worker.service", "[Service]\nExecStart=/bin/true\n[Install]\nWantedBy=default.target\n");
  f.select(["other"], { options: { opencode: { server: { url: origin, after_upgrade: policy } } } });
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
