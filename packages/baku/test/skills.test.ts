import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("style-pack follows the installed ba tag, including references, and checks offline", () => {
  const home = mkdtempSync(join(tmpdir(), "baku-skills-"));
  try {
    const bin = join(home, ".local/bin");
    const root = join(home, "data/baku");
    const pack = join(home, ".office/data/baku/style-pack");
    const source = "baku-0.7.0/.opencode/skills/style-pack";
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(root, "versions/0.7.0/skills/baku"), { recursive: true });
    symlinkSync("versions/0.7.0", join(root, "current"));
    writeFileSync(join(root, "current/skills/baku/SKILL.md"), "baku");
    writeFileSync(join(bin, "ba"), "#!/bin/sh\necho 'ba 0.7.0 (abc 2026-12-16)'\n", { mode: 0o755 });
    mkdirSync(join(home, source, "references"), { recursive: true });
    writeFileSync(join(home, source, "SKILL.md"), "style-pack");
    writeFileSync(join(home, source, "references/anatomy.md"), "reference");
    execFileSync("tar", ["-czf", "release.tar.gz", source], { cwd: home });
    writeFileSync(join(bin, "curl"), `#!/bin/sh
test "$2" = https://codeload.github.com/anomalyco/baku/tar.gz/refs/tags/v0.7.0 || exit 1
cat release.tar.gz
`, { mode: 0o755 });
    const run = (action: string) => spawnSync("/bin/bash", [join(import.meta.dir, "../scripts/skills.sh"), action], {
      cwd: home, encoding: "utf8", env: { HOME: home, XDG_DATA_HOME: join(home, "data"), PATH: `${bin}:/usr/bin:/bin` },
    });

    expect(run("check").stderr).toContain("run office up");
    expect(run("install").status).toBe(0);
    const reference = join(pack, "references/anatomy.md");
    expect(readFileSync(reference, "utf8")).toBe("reference");
    rmSync(join(home, "release.tar.gz"));
    expect(run("check").status).toBe(0);
    expect(run("install").status).toBe(0);
    writeFileSync(join(pack, ".version"), "0.6.1");
    expect(run("check").status).toBe(1);
    expect(run("install").status).not.toBe(0);
    expect(readFileSync(reference, "utf8")).toBe("reference");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
