import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppliedSettings } from "../../sdk/applied-settings.ts";
import type { PackageMetadata } from "../../sdk/selection.ts";
import type { Standard } from "../../packages/standard.ts";
import { standardProgram, typedProject } from "./typed-project.ts";

type Selection = string | [id: string, settings: AppliedSettings];

export async function packageProject(options?: { withInstaller?: boolean }) {
  const office = await typedProject({ ...options, socketFirewall: options?.withInstaller === true });
  const { write, dir, bin } = office;
  const path = (file: string) => join(dir, file);
  const has = (file: string) => existsSync(path(file));
  const shim = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  shim("docker", 'case "$*" in *" ps "*|*" ps") exit 0;; *) exit 1;; esac');
  shim("systemctl", "exit 1");
  shim("gh", "exit 1");
  const record = office.env.OFFICE_MACHINE_RECORD;
  mkdirSync(dirname(record), { recursive: true });
  writeFileSync(record, JSON.stringify({ office: { name: "studio", dir }, consented: "fixture", files: [] }));
  // An installing project keeps Socket Firewall, which the launcher requires: as office up linked it.
  if (options?.withInstaller === true) {
    mkdirSync(join(office.env.XDG_DATA_HOME, "office/host-tools/bin"), { recursive: true });
    writeFileSync(join(office.env.XDG_DATA_HOME, "office/host-tools/bin/sfw"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  }
  mkdirSync(join(office.home, ".opencode/bin"), { recursive: true });
  writeFileSync(join(office.home, ".opencode/bin/opencode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  function declare(id: string, definition: string, imports = "", requires: Array<string> = [], metadata: Pick<PackageMetadata, "access"> = {}) {
    write(`packages/local/${id}/index.ts`, `
      import { Console, Effect, Schema } from "effect";
      import { Package, PackageError, Registry } from "@office/core/sdk";
      import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      ${imports}
      export default Package.declare(import.meta.url, ${JSON.stringify({ id, description: id, requires, ...metadata })}, Package.define(${definition}));
    `);
  }

  function select(locals: Array<Selection>, standard: Parameters<typeof Standard>[0] = {}, imports = "", calls = "") {
    const modules = locals.map(item => typeof item === "string" ? [item] : item);
    write("office.ts", standardProgram(
      [imports, ...modules.map(([id], i) => `import Local${i} from "./packages/local/${id}/index.ts";`)].join("\n"),
      [calls, ...modules.map(([, settings], i) => `yield* Local${i}(${JSON.stringify(settings) ?? ""});`)].join("\n"),
      JSON.stringify({ cron: { overrides: {
        "package.references.update": { enabled: false },
        "package.office.upgrade-tools": { enabled: false },
        "package.opencode.upgrade": { enabled: false },
      } }, ...standard }),
    ));
  }

  select([]);
  return { ...office, path, has, shim, declare, select, sync: (status = 0) => office.cli(status, "sync", "--packages") };
}

export const read = (path: string) => readFileSync(path, "utf8");
export function write(path: string, text: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}
