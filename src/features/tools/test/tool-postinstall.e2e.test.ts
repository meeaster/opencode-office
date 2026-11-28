import { expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import type { MachineRecord } from "../../machine/record.ts";
import { git } from "../../../git.ts";
import { sha256 } from "../../../lib/hash.ts";
import { toolPath } from "../../../tool.ts";
import { defaultPins, editLock } from "../../../versions.ts";
import { hostMode, mode, rig } from "../../../../test/support/office-up.fixture.ts";
import { type DefinitionFixture, definitionFixture } from "../../../../test/support/package-definition.fixture.ts";
import { definitionText, officeRegistry, writePackage } from "../../../../test/support/test-package.ts";

const { write, read, fixture } = definitionFixture({ second: false });
const jq = "aqua:jqlang/jq";

function example(f: DefinitionFixture) {
  const source = join(f.dir, "packages/spec-kit");
  const config = join(f.dir, "office.yaml");

  cpSync(toolPath("examples/generated-skills/packages/spec-kit"), source, { recursive: true });
  write(config, `${read(config)}  - name: spec-kit\n    settings: {profile: original}\n  - name: skills\n    settings: {enabled: [spec-review]}\n`);

  return { config, script: join(source, "scripts/spec-review.ts") };
}

function stageTools(f: DefinitionFixture) {
  rig(f, write);
  mode(f, write, hostMode);
  const config = join(f.dir, "office.yaml");

  write(config, read(config).replace(/sfw: \{ version: ([^,]+), enabled: false \}/, "sfw: $1"));
  const sfw = '#!/bin/sh\nexec "$@"\n';
  const digest = sha256(sfw);
  const firewall = join(f.home, "machine/sfw/sfw");

  const record: MachineRecord = {
    office: { name: "office", dir: f.dir },
    consented: "fixture",
    files: [{ kind: "file", path: firewall, package: null, sha256: digest }],
  };

  write(firewall, sfw, 0o755);
  write(join(f.home, "record.json"), JSON.stringify(record));
  editLock(f.dir, sections => {
    const pin = sections.runtime ?? defaultPins;
    const checksum = `sha256:${digest}`;

    sections.runtime = { ...pin, sfw: { ...pin.sfw, platforms: { "linux-x64": checksum, "linux-arm64": checksum, "darwin-x64": checksum, "darwin-arm64": checksum } } };
    sections.tools.set(jq, { version: "1.8.1" });
  });

  write(join(f.home, "jq-fixture"), `#!/bin/sh
exec '${process.execPath}' -e 'console.log(JSON.stringify(JSON.parse(require("node:fs").readFileSync(process.argv.at(-1), "utf8")).packages["spec-kit"].profile))' -- "$@"
`, 0o755);
  write(join(f.home, "bin/jq"), "#!/bin/sh\nexit 90\n", 0o755);
  symlinkSync("/bin/bash", join(f.home, "bin/bash"));
  const registry = [...officeRegistry, { short: "bun", backends: ["core:bun"] }, { short: "jq", backends: [jq] }];

  write(join(f.home, ".local/share/office/host-tools/bin/mise"), `#!/bin/sh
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
`, 0o755);
}

test("up installs the tool and copies the example's enabled skill, with retries keyed by the applied release, script and settings", () => {
  const f = fixture("postinstall");
  const { config, script } = example(f);
  const original = read(script);
  const folder = join(f.dir, ".office/data/spec-kit/skills");
  const receipt = join(f.dir, ".office/data/spec-kit/.postinstall.json");
  const delivery = join(f.dir, ".agents/skills/spec-review");
  const ran = "postinstall ran scripts/spec-review.ts";

  git(["init", "-q", f.dir]);
  stageTools(f);

  write(config, read(config).replace(/^state: .*$/m, "  - name: shell-kit\n$&"));
  writePackage(join(f.dir, "packages/shell-kit/office.ts"), definitionText('{setup(ctx){tools.require(ctx,{name:"jq",minimum:"1.8.1",bin:["jq","helper"],postinstall:"verify.sh"})}}', 'import { tools } from "@office/tools";'), { dependencies: ["tools"] });
  write(join(f.dir, "packages/shell-kit/verify.sh"), `set -eu
test "$PWD" = "$OFFICE_ROOT"
test "$HOME" = '${f.home}'
test "$(command -v jq)" = "$OFFICE_ROOT/state/tools/current/bin/jq"
test "$(command -v jq)" -ef "$OFFICE_TOOL"
printf '%s\\n' "$HOME" > "$OFFICE_PACKAGE_DATA/home"
`);

  // Replace rig's pre-applied Bun with an executable that runs the actual script.
  const bunPath = join(f.dir, "state/tools/fixture/bun");
  const bunScript = `#!/bin/sh\nexec '${process.execPath}' "$@"\n`;
  const bunDigest = `sha256:${sha256(bunScript)}`;
  const record = join(f.dir, "state/tools/current/applied.json");
  const bunOriginal = `sha256:${sha256('#!/bin/sh\necho "bun 1.4.4"\n')}`;

  write(bunPath, bunScript, 0o755);
  write(record, read(record).replaceAll(bunOriginal, bunDigest));
  const deferred = f.cli(0, "sync", "--packages");

  expect(deferred.match(/^.*enabled skills spec-review are deferred: missing folder .office\/data\/spec-kit\/skills.*$/gm)).toHaveLength(1);
  expect(existsSync(receipt)).toBe(false);
  const first = f.cli(0, "up");

  expect(first).toContain(ran);
  expect(first).toContain("copied skill .agents/skills/spec-review");
  expect(read(join(f.home, "staging"))).toBe("installed jq\n");
  expect(read(join(f.dir, ".office/data/shell-kit/home")).trim()).toBe(f.home);
  expect(lstatSync(delivery).isDirectory()).toBe(true);
  expect(read(join(delivery, "SKILL.md"))).toContain('profile: "original"');
  expect(git(["check-ignore", ".agents/skills/spec-review/SKILL.md"], f.dir)).toContain(".agents/skills/spec-review/");
  expect(f.cli(0, "skills", "list")).toContain("spec-review");
  expect(f.cli(0, "up")).not.toContain(ran);
  expect(f.cli(0, "tools", "postinstall", "spec-kit")).not.toContain(ran);

  write(script, `${original}\n`);
  expect(f.cli(0, "up")).toContain(ran);
  write(config, read(config).replace("profile: original", "profile: revised"));
  f.cli(0, "sync", "--packages");
  expect(f.cli(0, "up")).toContain(ran);
  expect(read(join(delivery, "SKILL.md"))).toContain('profile: "revised"');

  editLock(f.dir, sections => sections.tools.set(jq, { version: "1.8.2" }));
  expect(f.cli(0, "up")).not.toContain(ran);
  expect(f.cli(0, "up", "--upgrade")).toContain(`tool jq 1.8.2 ${ran}`);
  expect(read(join(f.home, "staging"))).toBe("installed jq\ninstalled jq\n");
  expect(f.cli(0, "tools", "postinstall", "spec-kit", "--force")).toContain(ran);
  const helper = realpathSync(join(f.dir, "state/tools/current/bin/helper"));
  const approved = read(helper);

  write(helper, "#!/bin/sh\nexit 99\n", 0o755);
  expect(f.cli(1, "tools", "postinstall", "shell-kit", "--force")).toContain("its applied executable helper");
  write(helper, approved, 0o755);

  const goodKey = read(receipt);

  write(script, `${original.replace("Review profile:", "Replacement profile:")}\nthrow new Error("collection failed");\n`);
  const failure = f.cli(0, "up");

  expect(failure).toContain("postinstall scripts/spec-review.ts failed: exited 1");
  expect(failure).toContain("Executor running");
  expect(read(receipt)).toBe(goodKey);
  expect(read(join(folder, "spec-review/SKILL.md"))).toContain("Replacement profile:");
  expect(read(join(delivery, "SKILL.md"))).toContain('Review profile: "revised"');
  expect(f.cli(1, "tools", "postinstall", "spec-kit")).toContain("failed: exited 1");

  renameSync(folder, `${folder}.away`);
  expect(f.cli(0, "sync", "--packages")).toContain("enabled skills spec-review are deferred");
  expect(existsSync(delivery)).toBe(true);
  renameSync(`${folder}.away`, folder);
  write(config, read(config).replace("enabled: [spec-review]", "enabled: [spec-review, typo]"));
  expect(f.cli(1, "sync", "--packages")).toContain("skill typo is enabled, but no source offers it");
});

test("container mode reports each declared tool hook and never runs one; copied folder offers refuse symlinks", () => {
  const f = fixture("postinstall-container");

  example(f);
  rig(f, write);
  git(["init", "-q", f.dir]);
  f.cli(0, "sync", "--packages");

  const check = f.cli(1, "check");

  expect(check).toContain("package spec-kit: tool jq postinstall scripts/spec-review.ts does not run in container mode");
  expect(f.cli(1, "tools", "postinstall", "--force")).toContain("do not run in container mode");
  f.cli(0, "up");
  expect(existsSync(join(f.dir, ".office/data/spec-kit"))).toBe(false);

  const source = join(f.dir, ".office/data/spec-kit/skills/spec-review");

  mkdirSync(source, { recursive: true });
  write(join(source, "SKILL.md"), "# Review\n");
  symlinkSync("SKILL.md", join(source, "alias.md"));
  expect(f.cli(1, "sync", "--packages")).toContain("alias.md: symbolic link");
  unlinkSync(join(source, "alias.md"));

  const packageData = join(f.dir, ".office/data/spec-kit");
  const redirected = join(f.home, "redirected");

  renameSync(packageData, redirected);
  symlinkSync(redirected, packageData);
  expect(f.cli(1, "sync", "--packages")).toContain("must be a real folder inside the office, without symlinks");
});
