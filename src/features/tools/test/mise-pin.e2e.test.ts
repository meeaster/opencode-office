// The sequence the daily upgrade-tools job starts, through the compiled office: it bumps tools.mise
// in office.yaml and office.lock; sync and check keep working on the applied mise, check reports
// the bump as pending, and office up --upgrade installs it in host-tools, checked against
// office.lock, and applies it. GitHub's API and mise's release file are served on loopback.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseDocument } from "yaml";

import { hostPlatform } from "../runtime-pins.ts";
import { hostMode, mode, rig } from "../../../../test/support/office-up.fixture.ts";
import { definitionFixture } from "../../../../test/support/package-definition.fixture.ts";
import { defaultPins } from "../../../versions.ts";

const { exe, write, read, fixture } = definitionFixture({ second: false });

/** A server answering `answers` on loopback from a thread of its own (see github-api.worker.ts), and its origin. */
async function serve(answers: Record<string, unknown>) {
  const worker = new Worker(new URL("../../../../test/support/github-api.worker.ts", import.meta.url));
  const origin = new Promise<string>(resolve => worker.addEventListener("message", event => resolve(event.data), { once: true }));

  worker.postMessage(answers);

  return { worker, origin: await origin };
}

const bumped = "2026.11.15";

test.skipIf(hostPlatform() !== "linux-x64")("a mise bump the daily job records waits for office up --upgrade: sync and check run the applied mise, check says it is pending, and up --upgrade installs it checked against office.lock, then applies it", async () => {
  const f = fixture("misepin");

  await rig(f, write);
  mode(f, write, hostMode);
  f.cli(0, "up");
  const applied = () => JSON.parse(readFileSync(join(f.dir, "state/applied.json"), "utf8")).pins.mise.version;

  expect(applied()).toBe(defaultPins.mise.version);

  // The release file: a mise reporting the bumped version, the fixture's mise for everything else.
  const file = `#!/bin/sh\n[ "$*" != --version ] || { echo ${bumped}; exit 0; }\nexec "${join(f.home, "bin/mise")}" "$@"\n`;
  const digest = `sha256:${createHash("sha256").update(file).digest("hex")}`;
  const asset = `mise-v${bumped}-linux-x64`;
  const downloads = await serve({ [`/${asset}`]: file });
  const release = { tag_name: `v${bumped}`, target_commitish: "main", prerelease: false, draft: false, published_at: "2026-11-30T00:00:00Z", assets: [{ name: asset, state: "uploaded", digest, browser_download_url: `${downloads.origin}/${asset}` }] };
  const github = await serve({ [`/repos/jdx/mise/releases/tags/v${bumped}`]: release });

  try {
    Object.assign(f.env, { OFFICE_GITHUB_API_URL: github.origin });

    // What upgrade-tools writes: the version in office.yaml, its digest in office.lock.
    const config = join(f.dir, "office.yaml");
    const lockPath = join(f.dir, "office.lock");
    const lock = parseDocument(read(lockPath));

    write(config, read(config).replace(/^ {2}mise: \S+$/m, `  mise: { version: ${bumped}, minimum_release_age: 0d }`));
    lock.setIn(["mise"], { version: bumped, digest });
    write(lockPath, String(lock));

    f.cli(0, "sync", "--packages");
    const pending = Bun.spawnSync([exe, "--office", f.dir, "check"], { cwd: f.dir, env: f.env });
    const before = pending.stdout.toString() + pending.stderr.toString();

    expect(before).toContain(`pending upgrade: mise ${defaultPins.mise.version} → ${bumped}; office up --upgrade applies it`);
    expect(before).not.toContain("the shared tools run only mise");

    const upgraded = f.cli(0, "up", "--upgrade");

    expect(upgraded).toContain(`upgrading mise ${defaultPins.mise.version} → ${bumped}`);
    expect(upgraded).toContain(`installed mise ${bumped} in ${join(f.home, ".local/share/office/host-tools/bin/mise")}, checked against office.lock`);
    expect(read(join(f.home, ".local/share/office/host-tools/bin/mise"))).toBe(file);
    expect(applied()).toBe(bumped);

    const clean = Bun.spawnSync([exe, "--office", f.dir, "check"], { cwd: f.dir, env: f.env });
    const after = clean.stdout.toString() + clean.stderr.toString();

    expect(after).not.toContain("pending upgrade");
    expect(after).not.toContain("the shared tools run only mise");
    expect(clean.exitCode, after).toBe(pending.exitCode);
  } finally {
    downloads.worker.terminate();
    github.worker.terminate();
  }
}, 60_000);
