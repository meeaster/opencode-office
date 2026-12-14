import { mkdirSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { applyOfficeTools, builtinTools, fakeRegistry } from "../support/test-package.ts";
import { standardProgram, typedProject } from "../support/typed-project.ts";

export const disabled = {
  "package.references.update": { enabled: false },
  "package.office.upgrade-tools": { enabled: false },
  "package.opencode.upgrade": { enabled: false },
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

export async function lifecycleProject(withInstaller = false) {
  const o = await typedProject({ withInstaller, socketFirewall: withInstaller });
  const state = join(o.root, "runtime-state");
  const units = o.env.OFFICE_SYSTEMD_USER_DIR;
  const calls = join(o.home, "calls");
  const script = (name: string, text: string) => writeFileSync(join(o.bin, name), text, { mode: 0o755 });
  script("systemctl", manager);
  script("systemd-run", "#!/bin/sh\nexit 1\n");
  script("docker", `#!/bin/sh
echo "docker $*" >> "$HOME/calls"
echo "\${OFFICE_OPENCODE_URL-unset}" >> "$HOME/compose-env"
exit 0
`);
  script("mise", `#!/bin/sh
${fakeRegistry}
case "$1 $3" in "which --tool=pnpm@"*) echo "${o.bin}/pnpm";; "which --tool=github:SocketDev/sfw-free@"*) echo "${o.bin}/sfw";; esac
case "$1" in --version) echo 2026.11.7;; outdated) echo '{}';; esac
exit 0
`);
  // An installing project keeps Socket Firewall, which the launcher requires: as office up linked it.
  if (withInstaller) {
    o.write(relative(o.dir, join(o.env.XDG_DATA_HOME, "office/host-tools/bin/sfw")), '#!/bin/sh\nexec "$@"\n', 0o755);
  }
  await applyOfficeTools(state, builtinTools.filter(tool => tool.short === "bun"));
  function select(names: Array<string>, { imports = "", before = "", options = {}, name = "studio" } = {}) {
    const modules = names.map((id, i) => `import P${i} from "./packages/local/${id}/index.ts";`).join("\n");
    const calls = names.map((_, i) => `yield* P${i}();`).join("\n");
    const program = standardProgram(imports + "\n" + modules, before + "\n" + calls, JSON.stringify({
      cron: { overrides: disabled }, ...options,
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
