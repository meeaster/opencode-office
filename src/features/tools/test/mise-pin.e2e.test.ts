import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { Schema } from "effect";
import { run } from "../../../../test/support/effect.ts";

import { lifecycleProject } from "../../../../test/e2e/lifecycle-project.fixture.ts";
import { defaultPins, editLock } from "../../../versions.ts";

/** office.lock records the digest of mise's linux-x64 file, which only this platform's install checks. */
const linuxX64 = process.platform === "linux" && process.arch === "x64";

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

const rollback = "2026.11.14";
const bumped = "2026.11.15";
const original = defaultPins.mise.version;

const miseAsset = (version: string) => `mise-v${version}-linux-x64`;

test.skipIf(!linuxX64)("sync and check use applied mise until explicit upgrade verifies the locked bytes; rollback uses the same checks", async () => {
  using f = await lifecycleProject();
  f.consent();
  f.sync();
  f.cli(0, "up");
  const applied = () => Schema.decodeUnknownSync(AppliedMise)(readFileSync(join(f.state, "applied.json"), "utf8")).pins.mise.version;

  expect(applied()).toBe(original);

  // Each release file: a mise reporting its version, the fixture's mise for everything else.
  const fileOf = (version: string) => `#!/bin/sh\n[ "$*" != --version ] || { echo ${version}; exit 0; }\nexec "${join(f.bin, "mise")}" "$@"\n`;
  const digestOf = (version: string) => `sha256:${createHash("sha256").update(fileOf(version)).digest("hex")}`;
  const downloads = await serve(Object.fromEntries([bumped, rollback].map(version => [`/${miseAsset(version)}`, fileOf(version)])));
  const release = (version: string) => ({ tag_name: `v${version}`, target_commitish: "main", prerelease: false, draft: false, published_at: "2026-11-30T00:00:00Z", assets: [{ name: miseAsset(version), state: "uploaded", digest: digestOf(version), browser_download_url: `${downloads.origin}/${miseAsset(version)}` }] });
  const github = await serve(Object.fromEntries([bumped, rollback].map(version => [`/repos/jdx/mise/releases/tags/v${version}`, release(version)])));

  try {
    Object.assign(f.env, { OFFICE_GITHUB_API_URL: github.origin });

    const owner = f.read("office.ts");
    const pin = (version: string) => run(editLock(f.dir, sections => {
      if (!sections.runtime) {
        throw new Error("missing runtime pins");
      }
      sections.runtime.mise = { ...sections.runtime.mise, version, digest: digestOf(version) };
    }));
    const managed = join(f.env.XDG_DATA_HOME, "office/host-tools/bin/mise");

    await pin(bumped);
    f.sync();
    const pending = f.invoke("check");
    const before = pending.stdout + pending.stderr;
    expect(before).toContain(`pending upgrade: mise ${original} → ${bumped}; office up --upgrade applies it`);
    expect(before).not.toContain("the shared tools run only mise");
    expect(applied()).toBe(original);

    const upgraded = f.cli(0, "up", "--upgrade");

    expect(upgraded).toContain(`upgrading mise ${original} → ${bumped}`);
    expect(upgraded).toContain(`installed mise ${bumped} in ${managed}, checked against office.lock`);
    expect(readFileSync(managed, "utf8")).toBe(fileOf(bumped));
    expect(applied()).toBe(bumped);

    const clean = f.invoke("check");
    const after = clean.stdout + clean.stderr;

    expect(after).not.toContain("pending upgrade");
    expect(after).not.toContain("the shared tools run only mise");
    expect(clean.status, after).toBe(pending.status);

    await pin(rollback);
    const back = f.cli(0, "up", "--upgrade");

    expect(back).toContain(`downgrading mise ${bumped} → ${rollback}`);
    expect(back).toContain(`installed mise ${rollback} in ${managed}, checked against office.lock`);
    expect(readFileSync(managed, "utf8")).toBe(fileOf(rollback));
    expect(applied()).toBe(rollback);
    expect(f.read("office.ts")).toBe(owner);
  } finally {
    downloads.worker.terminate();
    github.worker.terminate();
  }
}, 60_000);
