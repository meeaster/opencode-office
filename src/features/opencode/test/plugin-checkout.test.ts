import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncClones } from "../../../commands/sync.ts";
import { silentStage } from "../../../report/index.ts";
import { run } from "../../../../test/support/effect.ts";
import { git } from "../../../../test/support/git.ts";
import { readOffice } from "../../../../test/support/office.ts";

test("a plugin updates in place, relinks an existing checkout offline, and keeps the link on retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "office-plugin-update-"));
  const dir = join(root, "office");
  const remote = join(root, "remote");
  const checkout = join(dir, ".office/plugins/imported");
  const link = join(dir, ".opencode/plugins/imported");

  try {
    git(["init", "-q", remote]);
    const commit = (version: string) => {
      writeFileSync(join(remote, "version"), version);
      git(["add", "version"], remote);
      git(["-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", version], remote);
    };
    commit("v1");
    mkdirSync(dir);
    writeFileSync(join(dir, "office.yaml"), JSON.stringify({
      name: "checkout", opencode: { mode: "host", url: "http://127.0.0.1:1" }, plugins: [{ name: "imported", repo: remote }],
    }));
    const office = await readOffice(dir);
    const sync = async () => (await run(syncClones(office, silentStage))).changes;

    expect(await sync()).toContain("cloned plugin .office/plugins/imported");
    const cloned = statSync(checkout).ino;
    const linked = lstatSync(link).ino;
    expect(await sync()).toEqual([]);
    commit("v2");
    expect(await sync()).toEqual(["updated plugin .office/plugins/imported"]);
    expect(readFileSync(join(link, "version"), "utf8")).toBe("v2");
    expect(statSync(checkout).ino).toBe(cloned);
    expect(lstatSync(link).ino).toBe(linked);

    rmSync(link);
    renameSync(remote, `${remote}.away`);
    const failed = { failure: expect.stringContaining("plugin Git operation failed") };
    expect(await sync()).toEqual(["linked .opencode/plugins/imported", failed]);
    expect(readlinkSync(link)).toBe("../../.office/plugins/imported");
    const relinked = lstatSync(link).ino;
    expect(await sync()).toEqual([failed]);
    expect(lstatSync(link).ino).toBe(relinked);
    renameSync(`${remote}.away`, remote);
    expect(await sync()).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
