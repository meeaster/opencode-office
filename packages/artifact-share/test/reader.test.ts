import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("Pages reproduces the local preview with only the synced renderer and public settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-pages-"));
  try {
    const pkg = join(dir, ".office/packages/artifact-share");
    const script = join(pkg, "scripts/build-site.ts");
    const bin = join(dir, "bin");
    const settings = join(dir, ".github/artifact-share/settings.json");
    const run = (...args: Array<string>) => spawnSync(process.execPath, [
      "--no-install", "--no-env-file", "--config=/dev/null", ...args,
    ], { cwd: dir, env: { ...process.env, PATH: bin }, encoding: "utf8" });
    mkdirSync(bin);
    mkdirSync(pkg, { recursive: true });
    cpSync(join(import.meta.dir, "../scripts"), join(pkg, "scripts"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"office":{"format":1}}');
    writeFileSync(join(dir, "office.ts"), 'throw new Error("must not run")');
    writeFileSync(join(pkg, "package.json"), '{"office":{"format":2}}');
    mkdirSync(join(dir, "artifacts/report"), { recursive: true });
    writeFileSync(join(dir, "artifacts/report/index.md"), "# Report\n\n```ts\nconst example = 42;\n```\n");
    const site = { url: "https://example.org/notes/", title: "A & B", theme: "dracula" };
    writeFileSync(join(bin, "office"), `#!/bin/sh
[ "$*" = "settings get artifact-share --office $PWD" ] || exit 1
echo '${JSON.stringify({ ...site, unrelated: "private" })}'
`, { mode: 0o700 });

    const preview = run(script, "preview");
    expect(preview.status, preview.stderr).toBe(0);
    const prepare = run(script, "--prepare");
    expect(prepare.status, prepare.stderr).toBe(0);
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual(site);

    rmSync(join(dir, ".office"), { recursive: true });
    rmSync(join(bin, "office"));
    const render = () => run(".github/artifact-share/scripts/build-site.ts", "site", "--prepared");
    const result = render();
    expect(result.status, result.stderr).toBe(0);
    const page = readFileSync(join(dir, "site/report/index.html"), "utf8");
    expect(page).toBe(readFileSync(join(dir, "preview/report/index.html"), "utf8"));
    expect(page).toContain('data-theme="dracula"');
    expect(page).toContain('property="og:site_name" content="A &amp; B"');
    expect(page).toContain('property="og:url" content="https://example.org/notes/report/"');
    expect(page).toContain("example");

    writeFileSync(settings, JSON.stringify({ title: site.title, theme: site.theme }));
    const incomplete = render();
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain("url must be a string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
