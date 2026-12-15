import { parseDocument } from "yaml";
import { mkdirSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyOfficeTools, builtinTools, fakeRegistry } from "../support/test-package.ts";
import { noFirewallTools, standardProgram, typedProject } from "../support/typed-project.ts";

export const disabled = {
  "package.references.update": { enabled: false },
  "package.office.upgrade-tools": { enabled: false },
};

export function declaration(id: string, definition: string, imports = "", metadata = "") {
  return `
    import { Effect, Schema } from "effect";
    import { Package, PackageError, Registry } from "@office/core/sdk";
    import { appendFileSync, existsSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    ${imports}
    export default Package.declare(import.meta.url, { id: "${id}", description: "fixture", ${metadata} }, Package.define(${definition}));
  `;
}

const manager = `#!/bin/sh
echo "systemctl $*" >> "$HOME/calls"
shift
state="$HOME/manager"
mkdir -p "$state"
for arg; do case "$arg" in *.timer|*.service) unit=$arg;; esac; done
case "$1" in
  show)
    [ -n "$unit" ] || exit 0
    [ -f "$OFFICE_SYSTEMD_USER_DIR/$unit" ] && echo "FragmentPath=$OFFICE_SYSTEMD_USER_DIR/$unit"
    printf 'DropInPaths=\\nNeedDaemonReload=no\\n'
    if [ -f "$state/$unit.failed" ]; then echo ActiveState=failed
    elif [ -f "$state/$unit" ] && [ ! -f "$HOME/inactive/$unit" ]; then
      n=$(cat "$state/$unit")
      printf 'ActiveState=active\\nMainPID=%s\\nInvocationID=run-%s\\nUnitFileState=enabled\\n' "$n" "$n"
    else printf 'ActiveState=inactive\\nMainPID=0\\n'; fi;;
  start|restart)
    rm -f "$state/$unit.failed"
    if [ -f "$state/broken" ]; then rm -f "$state/$unit"; : > "$state/$unit.failed"
    else n=$(( $(cat "$state/counter" 2>/dev/null || echo 100) + 1 )); echo "$n" > "$state/counter"; echo "$n" > "$state/$unit"; fi;;
  enable) for arg; do case "$arg" in *.timer) echo 1 > "$state/$arg";; esac; done;;
  disable|stop) for arg; do case "$arg" in *.timer|*.service) rm -f "$state/$arg" "$state/$arg.failed";; esac; done;;
esac
exit 0
`;

export async function lifecycleProject(withInstaller = false, realSecrets = false, socketFirewall = false, moreTools: Parameters<typeof applyOfficeTools>[1] = []) {
  const o = await typedProject({ withInstaller, socketFirewall });
  const state = join(o.root, "runtime-state");
  const units = o.env.OFFICE_SYSTEMD_USER_DIR;
  const calls = join(o.home, "calls");
  const script = (name: string, text: string) => writeFileSync(join(o.bin, name), text, { mode: 0o755 });
  script("systemctl", manager);
  script("systemd-run", "#!/bin/sh\nexit 1\n");
  script("docker", `#!/bin/sh
echo "docker $*" >> "$HOME/calls"
exit 0
`);
  script("mise", `#!/bin/sh
${fakeRegistry}
case "$1 $3" in "which --tool=pnpm@"*) echo "${o.bin}/pnpm";; esac
case "$1" in --version) echo 2026.11.7;; outdated) echo '{}';; esac
exit 0
`);
  await applyOfficeTools(state, [...builtinTools.filter(tool => tool.short === "bun"), ...moreTools], { real: realSecrets });
  function select(names: Array<string>, { imports = "", before = "", options = {}, name = "studio" } = {}) {
    const modules = names.map((id, i) => `import P${i} from "./packages/local/${id}/index.ts";`).join("\n");
    const calls = names.map((_, i) => `yield* P${i}();`).join("\n");
    const program = standardProgram(imports + "\n" + modules, before + "\n" + calls, JSON.stringify({
      tools: socketFirewall ? {} : noFirewallTools, cron: { overrides: disabled }, ...options,
    }));
    o.write("office.ts", program.replace('{ name: "studio" }', JSON.stringify({ name, state })));
  }
  function consent() {
    mkdirSync(o.env.OFFICE_MACHINE_DIR, { recursive: true });
    writeFileSync(o.env.OFFICE_MACHINE_RECORD, JSON.stringify({ office: { name: "studio", dir: o.dir }, consented: "fixture", files: [] }));
    o.write("../home/.opencode/bin/opencode", "#!/bin/sh\nexit 0\n", 0o755);
  }
  select([]);
  return {
    ...o, state, units, select, consent,
    pkg: (id: string, definition: string, imports = "", metadata = "") =>
      o.write(`packages/local/${id}/index.ts`, declaration(id, definition, imports, metadata)),
    files: () => existsSync(units) ? readdirSync(units).sort() : [],
    take: () => {
      const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      rmSync(calls, { force: true });
      return lines;
    },
    sync: () => o.cli(0, "sync", "--packages"),
  };
}
export type LifecycleProject = Awaited<ReturnType<typeof lifecycleProject>>;

export function launchUnit(f: LifecycleProject, unit: string) {
  // Run this unit's emitted ExecStart with its Environment lines. Delegate every other
  // manager operation to the fixture; it records invocation IDs and active state.
  const manager = join(f.bin, "systemctl");
  const shim = readFileSync(manager, "utf8");
  writeFileSync(manager, shim.replace('case "$1" in', `if [ "$unit" = "${unit}" ]; then
  case "$1" in
    try-restart|restart) kill "$(cat "$state/$unit")" || exit 1;;
  esac
  case "$1" in
    start|try-restart|restart) python3 "$HOME/start.py" "$OFFICE_SYSTEMD_USER_DIR/$unit" > "$state/$unit"; exit $?;;
    disable) [ ! -f "$state/$unit" ] || kill "$(cat "$state/$unit")";;
  esac
fi
case "$1" in`));
  writeFileSync(join(f.home, "start.py"), `import json, os, re, subprocess, sys
env = dict(os.environ)
def words(line):
    return [json.loads(word).replace("%%", "%") for word in re.findall(r'"(?:\\\\.|[^"\\\\])*"', line)]
for line in open(sys.argv[1]):
    if line.startswith("Environment="):
        key, value = words(line)[0].split("=", 1)
        env[key] = value
    if line.startswith("ExecStart="):
        argv = [word.replace("$$", "$") for word in words(line)]
with open(os.path.join(env["HOME"], "server.log"), "w") as log:
    print(subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True).pid)
`);
  const marker = join(f.home, "manager", unit);
  return { marker, stop: () => {
    if (existsSync(marker)) {
      const pid = Number(readFileSync(marker, "utf8"));
      if (pid > 1) {
        process.kill(pid, "SIGTERM");
      }
    }
  } };
}

export function installFirewall(f: LifecycleProject) {
  f.write("../home/.profile", `. "${f.env.OFFICE_MACHINE_DIR}/env.sh"\n`);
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
  return sfw;
}
