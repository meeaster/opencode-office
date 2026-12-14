import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { fakeRegistry } from "../../../../test/support/test-package.ts";

test("a failed Socket Firewall install stops office up before any tool install", async () => {
  using f = await lifecycleProject();
  f.consent();
  f.write("machine.mise.toml", '[tools]\n"github:SocketDev/sfw-free" = "1.16.1"\npnpm = "12.29.0"\n');
  const log = join(f.home, "mise-calls");
  // A mise whose install of sfw fails, logging every call.
  f.write("../bin/mise", `#!/bin/sh
echo "$*" >> '${log}'
${fakeRegistry}case "$1" in
  --version) echo 2026.11.7 ;;
  install) echo "sfw download refused" >&2; exit 1 ;;
  which) exit 1 ;;
  outdated) echo '{}' ;;
esac
exit 0
`, 0o755);

  f.sync();
  const out = f.cli(1, "up");
  expect(out).toContain("mise didn't install github:SocketDev/sfw-free 1.16.1");
  const installs = readFileSync(log, "utf8").split("\n").filter(line => /^(install|upgrade) /.test(line));
  expect(installs).toEqual(["install github:SocketDev/sfw-free@1.16.1"]);
}, 30_000);