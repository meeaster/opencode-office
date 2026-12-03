// The sequence the daily upgrade-tools job starts, through the compiled office: it bumps tools.mise
// in office.yaml and office.lock; sync and check keep working on the applied mise, check reports
// the bump as pending, and office up --upgrade installs it in host-tools, checked against
// office.lock, and applies it; the pin moved back is applied the same way. GitHub's API and mise's
// release files are served on loopback.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Schema } from "effect";
import { parseDocument } from "yaml";

import { hostPlatform } from "../runtime-pins.ts";
import { hostMode, mode, rig } from "../../../../test/support/office-up.fixture.ts";
import { definitionFixture } from "../../../../test/support/package-definition.fixture.ts";
import { defaultPins } from "../../../versions.ts";

const { exe, write, read, fixture } = definitionFixture({ second: false });

/** A server answering `answers` on loopback from a thread of its own (see github-api.worker.ts), and its origin. */
async function serve(answers: Record<string, Schema.Json>) {
  const worker = new Worker(new URL("../../../../test/support/github-api.worker.ts", import.meta.url));
  const origin = new Promise<string>(resolve => {
    worker.addEventListener("message", event => resolve(event.data), { once: true });
  });

  worker.postMessage(answers);

  return { worker, origin: await origin };
}

const AppliedMise = Schema.fromJsonString(Schema.Struct({ pins: Schema.Struct({ mise: Schema.Struct({ version: Schema.String }) }) }));

const bumped = "2026.11.15";
const original = defaultPins.mise.version;

const miseAsset = (version: string) => `mise-v${version}-linux-x64`;

test.skipIf(hostPlatform() !== "linux-x64")("a mise bump the daily job records waits for office up --upgrade: sync and check run the applied mise, check says it is pending, and up --upgrade installs it checked against office.lock, then applies it; moved back, it goes back the same way", async () => {
  const f = fixture("misepin");

  await rig(f, write);
  mode(f, write, hostMode);
  f.cli(0, "up");
  const applied = () => Schema.decodeUnknownSync(AppliedMise)(readFileSync(join(f.dir, "state/applied.json"), "utf8")).pins.mise.version;

  expect(applied()).toBe(original);

  // Each release file: a mise reporting its version, the fixture's mise for everything else.
  const fileOf = (version: string) => `#!/bin/sh\n[ "$*" != --version ] || { echo ${version}; exit 0; }\nexec "${join(f.home, "bin/mise")}" "$@"\n`;
  const digestOf = (version: string) => `sha256:${createHash("sha256").update(fileOf(version)).digest("hex")}`;
  const downloads = await serve(Object.fromEntries([bumped, original].map(version => [`/${miseAsset(version)}`, fileOf(version)])));
  const release = (version: string) => ({ tag_name: `v${version}`, target_commitish: "main", prerelease: false, draft: false, published_at: "2026-11-30T00:00:00Z", assets: [{ name: miseAsset(version), state: "uploaded", digest: digestOf(version), browser_download_url: `${downloads.origin}/${miseAsset(version)}` }] });
  const github = await serve(Object.fromEntries([bumped, original].map(version => [`/repos/jdx/mise/releases/tags/v${version}`, release(version)])));

  try {
    Object.assign(f.env, { OFFICE_GITHUB_API_URL: github.origin });

    // What upgrade-tools writes: the version in office.yaml, its digest in office.lock.
    const config = join(f.dir, "office.yaml");
    const lockPath = join(f.dir, "office.lock");
    const pin = (version: string) => {
      const lock = parseDocument(read(lockPath));

      write(config, read(config).replace(/^ {2}mise: .+$/m, `  mise: { version: ${version}, minimum_release_age: 0d }`));
      lock.setIn(["mise"], { version, digest: digestOf(version) });
      write(lockPath, String(lock));
    };
    const managed = join(f.home, ".local/share/office/host-tools/bin/mise");

    pin(bumped);

    f.cli(0, "sync", "--packages");
    const pending = Bun.spawnSync([exe, "--office", f.dir, "check"], { cwd: f.dir, env: f.env });
    const before = pending.stdout.toString() + pending.stderr.toString();

    expect(before).toContain(`pending upgrade: mise ${original} → ${bumped}; office up --upgrade applies it`);
    expect(before).not.toContain("the shared tools run only mise");

    const upgraded = f.cli(0, "up", "--upgrade");

    expect(upgraded).toContain(`upgrading mise ${original} → ${bumped}`);
    expect(upgraded).toContain(`installed mise ${bumped} in ${managed}, checked against office.lock`);
    expect(read(managed)).toBe(fileOf(bumped));
    expect(applied()).toBe(bumped);

    const clean = Bun.spawnSync([exe, "--office", f.dir, "check"], { cwd: f.dir, env: f.env });
    const after = clean.stdout.toString() + clean.stderr.toString();

    expect(after).not.toContain("pending upgrade");
    expect(after).not.toContain("the shared tools run only mise");
    expect(clean.exitCode, after).toBe(pending.exitCode);

    pin(original);
    const back = f.cli(0, "up", "--upgrade");

    expect(back).toContain(`downgrading mise ${bumped} → ${original}`);
    expect(back).toContain(`installed mise ${original} in ${managed}, checked against office.lock`);
    expect(read(managed)).toBe(fileOf(original));
    expect(applied()).toBe(original);
  } finally {
    downloads.worker.terminate();
    github.worker.terminate();
  }
}, 60_000);
