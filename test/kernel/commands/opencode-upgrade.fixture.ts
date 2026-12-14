import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { ConfigProvider, Effect } from "effect";

import { shellQuote } from "../../../src/features/tools/sfw.ts";
import { readCompleted } from "../../../src/typed-publication/record.ts";
import { run } from "../../support/effect.ts";
import { standardProgram, typedProject } from "../../support/typed-project.ts";

export async function upgradeFixture() {
  const project = await typedProject();
  const { root } = project;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/api/info" || request.headers.get("authorization") !== `Basic ${btoa("opencode:fixture-password")}`) {
        return new Response(null, { status: 401 });
      }

      return new Response(readFileSync(join(root, "info.json"), "utf8"), { headers: { "content-type": "application/json" } });
    },
  });

  function write(path: string, text: string, mode = 0o644): void {
    const absolute = join(root, path);

    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, text, { mode });
  }

  const unit = "office-studio-opencode.service";

  function state(pid: number, version: string, active = true): void {
    const file = join(root, `units/${unit}`);
    const status = `FragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=no\nUnitFileState=enabled\nActiveState=${active ? "active" : "inactive"}\nSubState=${active ? "running" : "dead"}\nMainPID=${active ? pid : 0}\nExecMainPID=${pid}\nExecMainCode=1\nExecMainStatus=${active ? 0 : 143}\n`;
    const registration = { pid, url: server.url.origin };

    write("unit-status", status);
    write("info.json", JSON.stringify({ pid, version }));
    write("state/opencode/service.json", JSON.stringify(registration));
  }

  function publish(override?: { schedule: string } | { enabled: false }, managed = true) {
    project.write("office.ts", standardProgram("", "", JSON.stringify({
      opencode: managed ? { server: { url: server.url.origin } } : {},
      cron: { overrides: override ? { "package.opencode.upgrade": override } : {} },
    })));
    project.cli(0, "sync", "--packages");
    return run(readCompleted(project.dir).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: project.env }))));
  }

  async function managed() {
    const applied = await publish();
    write(`units/${unit}`, "# A recorded unit fixture\n");
    write("home/.local/share/office/studio/secrets.env", "OPENCODE_PASSWORD=fixture-password\n");
    write("home/.local/share/office/studio/managed-opencode.wanted", "");
    write("installed", "2.3.1\n");
    write("machine/env.sh", "export OPENCODE_DISABLE_AUTOUPDATE=1 NO_PROXY='*'\n");

    const place = shellQuote(root);

    write("home/.opencode/bin/opencode", `#!/bin/sh\nset -eu\nr=${place}
if [ "$1" = "--version" ]; then cat "$r/installed"; exit; fi
test "$1" = upgrade
test "$OPENCODE_DISABLE_AUTOUPDATE" = 1
test -z "\${NO_PROXY-}"
test -z "\${PROVIDER_FIXTURE-}"
printf 'opencode upgrade\\n' >> "$r/calls"
if [ -f "$r/hold-open" ] && mkdir "$r/open-entered"; then
  while test -f "$r/hold-open"; do sleep .05; done
fi
if [ -f "$r/fail-open" ]; then exit 5; fi
if [ -f "$r/next" ]; then cp "$r/next" "$r/installed"; fi
`, 0o755);
    // Socket Firewall at the stable link office up points at mise's install of machine.mise.toml's sfw.
    write("data/office/host-tools/bin/sfw", `#!/bin/sh
test "$#" = 2 && test "$1" = opencode && test "$2" = upgrade || exit 9
printf 'screened\\n' >> ${place}/calls
exec "$@"
`, 0o755);
    write("bin/systemctl", `#!/bin/sh\nset -eu\nr=${place}
test "$1" = "--user"
case "$2" in
  show) cat "$r/unit-status" ;;
  try-restart)
    test "$3" = ${unit}
    printf 'try-restart\\n' >> "$r/calls"
    sed -i 's/PID=2200$/PID=3300/' "$r/unit-status"
    printf '{"pid":3300,"version":"%s"}' "$(cat "$r/installed")" > "$r/info.json"
    printf '{"pid":3300,"url":"${server.url.origin}"}' > "$r/state/opencode/service.json"
    ;;
  *) exit 9 ;;
esac
`, 0o755);

    state(2200, "2.3.1");

    const record = (relative: string) => {
      const path = join(root, relative);

      return { path, kind: "file", package: null, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
    };

    write("machine/machine.json", JSON.stringify({
      office: { dir: project.dir, name: "studio" }, consented: "fixture",
      files: [
        { ...record(`units/${unit}`), service: "opencode", program: join(root, "home/.opencode/bin/opencode") },
        record("machine/env.sh"),
      ],
    }));
    return applied;
  }

  async function result() {
    const child = Bun.spawn([project.exe, "--office", project.dir, "applied", "host-opencode-upgrade"], {
      cwd: project.dir, stdout: "pipe", stderr: "pipe",
      env: { ...project.env, PROVIDER_FIXTURE: "not sent to the upgrade", NO_PROXY: "*" },
    });
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);

    return { code, out, error };
  }

  function calls(): Array<string> {
    const path = join(root, "calls");

    return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  }

  return {
    project, root, write, state, publish, managed, result, calls,
    async [Symbol.asyncDispose]() {
      await server.stop(true);
      project[Symbol.dispose]();
    },
  };
}
