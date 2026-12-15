import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "./lifecycle-project.fixture.ts";

const read = (path: string) => readFileSync(path, "utf8");

test("a Doop upgrade requires exact old volume names; a partial backup cannot advance applied state", async () => {
  using f = await lifecycleProject();
  f.select([], { imports: 'import { Design } from "@office/core/design";', before: "yield* Design({ opencode_mcp: false });" });
  f.cli(0, "pin");
  f.sync();
  const pg = "office-studio_doop-pg";
  const assets = "office-studio_doop-assets";
  const calls = join(f.home, "docker.calls");
  const mode = join(f.home, "inspect-mode");
  const installed = join(f.dir, ".office/packages/design/compose.yaml");
  const applied = join(f.state, "packages/design/compose.yaml");
  const record = join(f.state, "applied.json");
  writeFileSync(join(f.bin, "docker"), `#!/bin/sh
echo "$*" >> "$HOME/docker.calls"
case "$1 $2" in
  "volume inspect")
    [ "$3 $4" = '--format {{.Name}}' ] || exit 2
    case "$5" in
      ${pg}) echo "$5";;
      ${assets})
        IFS= read -r mode < "$HOME/inspect-mode"
        case "$mode" in
          denied) echo "$5"; echo PRIVATE_DIAGNOSTIC >&2; exit 1;;
          similar) echo "$5-extra";;
          extra) printf '%s\\nPRIVATE_DIAGNOSTIC\\n' "$5";;
          ok) echo "$5";;
          *) exit 2;;
        esac;;
      *) exit 3;;
    esac;;
  "run --rm"|"build -t"|"compose -p") ;;
  *) exit 3;;
esac\n`);
  f.cli(0, "up");
  // Model an older applied release, retaining exactly its real volume names and mounts.
  const old = read(applied).replace("restart: unless-stopped", "restart: always");
  const oldRecord = `${read(record)}\n`;

  writeFileSync(applied, old);
  writeFileSync(record, oldRecord);

  for (const answer of ["denied", "similar", "extra"]) {
    writeFileSync(mode, `${answer}\n`);
    writeFileSync(calls, "");
    const output = f.cli(1, "up", "--upgrade");

    expect(output).toContain(`docker volume inspect ${assets}: ${answer === "denied" ? "exit 1" : "unexpected name"}`);
    expect(output).not.toContain("PRIVATE_DIAGNOSTIC");
    const trace = read(calls);

    expect(trace).not.toMatch(/volume ls|dial-stdio/);
    expect(trace).toContain("stop doop doop-db");
    expect(trace).toContain(`${pg}:/data:ro`);
    expect(trace).not.toContain(`${assets}:/data:ro`);
    expect(trace).not.toContain("up -d");
    expect(read(applied)).toBe(old);
    expect(read(record)).toBe(oldRecord);
  }

  writeFileSync(mode, "ok\n");
  writeFileSync(calls, "");
  f.cli(0, "up", "--upgrade");
  expect(read(calls)).toContain(`${pg}:/data:ro`);
  expect(read(calls)).toContain(`${assets}:/data:ro`);
  expect(read(calls)).toContain("up -d");
  expect(read(applied)).toBe(read(installed));
  expect(read(record)).not.toBe(oldRecord);
}, 30_000);
