import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { LifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { sha256 } from "../../../lib/hash.ts";
import { toolPath } from "../../../tool.ts";
import { defaultPins, editLock } from "../../../versions.ts";
import { run } from "../../../../test/support/effect.ts";
import { officeRegistry } from "../../../../test/support/test-package.ts";
import type { MachineRecord } from "../../machine/record.ts";

export const jq = "aqua:jqlang/jq";
export const read = (path: string) => readFileSync(path, "utf8");
export const ran = "postinstall ran scripts/spec-review.ts";
export const script = "packages/local/spec-kit/scripts/spec-review.ts";

export async function example(f: LifecycleProject) {
  const original = read(toolPath("examples/generated-skills/packages/spec-kit/scripts/spec-review.ts"));
  const imports = 'import { tools } from "@office/core/tools/handles";';
  f.write(script, original);
  f.pkg("spec-kit", `{
    settings: Schema.Struct({ profile: Schema.String }),
    setup: ctx => Effect.gen(function* () {
      yield* tools.require(ctx, { name: "jq", minimum: "1.8.1", bin: "jq", postinstall: "scripts/spec-review.ts" });
      yield* tools.require(ctx, { name: "bun", minimum: "1.4.4", bin: "bun" });
      yield* skills.add(ctx, { folder: ".office/data/spec-kit/skills" });
    }),
  }`, `${imports} import { skills } from "@office/core/skills/handles";`, 'requires: ["skills", "tools"]');
  f.pkg("shell-kit", `{
    setup: ctx => tools.require(ctx, { name: "jq", minimum: "1.8.1", bin: ["jq", "helper"], postinstall: "verify.sh" }),
  }`, imports, 'requires: ["tools"]');
  f.write("packages/local/shell-kit/verify.sh", `set -eu
test "$PWD" = "$OFFICE_ROOT"
test "$HOME" = '${f.home}'
test "$(command -v jq)" = '${f.state}/tools/current/bin/jq'
test "$(command -v jq)" -ef "$OFFICE_TOOL"
printf '%s\\n' "$HOME" > "$OFFICE_PACKAGE_DATA/home"
`);
  const select = (profile: string, enabled = ["spec-review"]) => f.select(["shell-kit"], {
    imports: 'import { Skills } from "@office/core/skills"; import Spec from "./packages/local/spec-kit/index.ts";',
    before: `yield* Skills({ enabled: ${JSON.stringify(enabled)} }); yield* Spec({ profile: "${profile}" });`,
    options: { tools: {} },
  });
  select("original");
  f.cli(0, "pin");
  await recordFirewall(f);
  await run(editLock(f.dir, sections => { sections.tools.set(jq, { version: "1.8.1" }); }));
  writeFileSync(join(f.home, "jq-fixture"), `#!/bin/sh
exec '${process.execPath}' -e 'console.log(JSON.stringify(JSON.parse(require("node:fs").readFileSync(process.argv.at(-1), "utf8")).packages["spec-kit"].profile))' -- "$@"
`, { mode: 0o755 });
  writeFileSync(join(f.bin, "jq"), "#!/bin/sh\nexit 90\n", { mode: 0o755 });
  const registry = [...officeRegistry, { short: "bun", backends: ["core:bun"] }, { short: "jq", backends: [jq] }];
  writeFileSync(join(f.bin, "mise"), `#!/bin/sh
set -eu
case "$1" in
  --version) echo '${defaultPins.mise.version}' ;;
  registry) echo '${JSON.stringify(registry)}' ;;
  install)
    if [ -f "$PWD/mise.toml" ]; then
      /bin/mkdir -p "$MISE_DATA_DIR/bin"
      /bin/cp "$HOME/jq-fixture" "$MISE_DATA_DIR/bin/jq"
      /bin/cp "$HOME/jq-fixture" "$MISE_DATA_DIR/bin/helper"
      echo "installed jq" >> "$HOME/staging"
    fi
    ;;
  where) echo "$MISE_DATA_DIR" ;;
  which) [ -f "$MISE_DATA_DIR/bin/$2" ] && echo "$MISE_DATA_DIR/bin/$2" ;;
  *) exit 1 ;;
esac
`);
  const bunPath = join(f.state, "tools/fixture/bun");
  const bunScript = `#!/bin/sh\nexec '${process.execPath}' "$@"\n`;
  const record = join(f.state, "tools/current/applied.json");
  writeFileSync(record, read(record).replaceAll(sha256(read(bunPath)), sha256(bunScript)));
  writeFileSync(bunPath, bunScript);
  return {
    select, original, folder: join(f.dir, ".office/data/spec-kit/skills"),
    receipt: join(f.dir, ".office/data/spec-kit/.postinstall.json"), delivery: join(f.dir, ".agents/skills/spec-review"),
  };
}

/** Socket Firewall installed where office installs it, matching office.lock, with this machine managed by the office. */
async function recordFirewall(f: LifecycleProject) {
  const path = join(f.env.XDG_DATA_HOME, "office/host-tools/bin/sfw");
  const script = '#!/bin/sh\nexec "$@"\n';
  const digest = sha256(script);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, script, { mode: 0o755 });
  mkdirSync(dirname(f.env.OFFICE_MACHINE_RECORD), { recursive: true });
  writeFileSync(f.env.OFFICE_MACHINE_RECORD, JSON.stringify({ office: { name: "studio", dir: f.dir }, consented: "fixture", files: [] } satisfies MachineRecord));
  await run(editLock(f.dir, sections => {
    if (!sections.runtime) {
      throw new Error("missing runtime pins");
    }
    const checksum = `sha256:${digest}`;
    sections.runtime.sfw = {
      // A version the launcher never ships, whose pin may carry the fixture's own digest.
      ...sections.runtime.sfw, version: "0.0.1", digest: checksum,
      platforms: { "linux-x64": checksum, "linux-arm64": checksum, "darwin-x64": checksum, "darwin-arm64": checksum },
    };
  }));
}
