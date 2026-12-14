import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { upgradeTools } from "../../../src/commands/upgrade.ts";
import { defaultPins } from "../../../src/versions.ts";
import { silentStage } from "../../../src/report/index.ts";
import { failureOf, run } from "../../support/effect.ts";
import { git as runGit } from "../../support/git.ts";
import { fakeMise, miseFailure } from "../../support/mise.ts";
import { writeRuntimeLock } from "../../support/runtime-lock.ts";
import { beginApplication, completeApplication, readCompleted } from "../../../src/typed-publication/record.ts";
import { readUnit, writeUnit } from "../../support/typed-unit.ts";
import { sharedToolsLock } from "../../support/test-package.ts";

test("upgrade-tools commits only successful pin/lock pairs and leaves the owner's index alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "office-upgrade-commit-"));
  const cwd = join(root, "studio");
  const pin = '[tools]\njq = "1.7.1" # owner comment\n';
  const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
  const read = (file: string) => readFileSync(join(cwd, file), "utf8");
  const git = (...args: Array<string>) => runGit(args, cwd);

  try {
    writeUnit(cwd, { standard: { tools: {
      // Socket Firewall off, so the native pins' installs run mise itself.
      executor: { pin: defaultPins.executor.version }, mise: { pin: defaultPins.mise.version }, sfw: { pin: defaultPins.sfw.version, enabled: false },
    } } });
    const project = await readUnit(cwd);
    const pending = await run(beginApplication({ ...project, fingerprint: project.fingerprintBefore }));
    await run(completeApplication(pending));
    const { office, toolInputs } = await run(readCompleted(project.installation));
    await writeRuntimeLock(office);
    const job = async (fail?: "install" | "lock", commit = true) => {
      const lines: Array<string> = [];
      const log = (line: string) => Effect.sync(() => { lines.push(line); });
      const mise = fakeMise({
        executable: "mise",
        releases: { jq: ["1.7.1", "1.8.0"].map(version => ({ version, published: "2020-01-01" })) },
      }, {
        install: () => fail === "install" ? Effect.fail(miseFailure("install failed")) : Effect.void,
        lock: () => Effect.gen(function* () {
          write("mise.lock", "lock 1.8.0\n");
          if (fail === "lock") {
            return yield* miseFailure("interrupted lock");
          }
        }),
      });
      const upgrade = upgradeTools(office, { ...silentStage, error: log, warn: log }, { commit, packages: toolInputs, applied: true }).pipe(Effect.provide(mise.layer));
      if (fail) {
        await failureOf(upgrade);
      } else {
        await run(upgrade);
      }
      return lines.join("\n");
    };
    write("mise.toml", pin);
    write("mise.lock", "original lock\n");
    write("notes", "baseline\n");
    git("init", "-q");
    git("add", "office.ts", "office.lock", "mise.toml", "mise.lock", "notes");
    git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline");
    write("notes", "staged notes\n");
    git("add", "notes");
    write("notes", "working notes\n");
    const local = `${read("office.lock")}\n${sharedToolsLock()}`;
    write("office.lock", local);
    const staged = git("diff", "--cached");

    const skipped = git("rev-parse", "HEAD");

    // A failed lock restores mise.toml and its lock, and commits nothing.
    expect(await job("lock")).toContain("mise lock failed");
    expect(git("rev-parse", "HEAD")).toBe(skipped);
    expect(read("mise.toml")).toBe(pin);
    expect(read("mise.lock")).toBe("original lock\n");

    // The owner's staged lock keeps its pair out of the job's commit.
    write("mise.lock", "owner's staged lock\n");
    git("add", "mise.lock");

    expect(await job()).toContain("Skipped mise.toml and mise.lock: uncommitted changes");
    expect(git("rev-parse", "HEAD")).toBe(skipped);
    expect(read("mise.lock")).toBe("owner's staged lock\n");
    git("reset", "-q", "--", "mise.lock");
    git("checkout", "-q", "--", "mise.lock");

    expect(await job("install")).toContain("install failed");
    expect(git("rev-parse", "HEAD")).toBe(skipped);
    expect(read("mise.toml")).toBe(pin);
    expect(read("mise.lock")).toBe("original lock\n");
    const log = await job();
    expect(log).toContain("Skipped office.lock: uncommitted changes");
    expect(log).toContain("no longer matches the applied tool demands");
    expect(read("office.lock")).toBe(local);
    expect(git("diff", "--name-only", "HEAD^", "HEAD")).toBe("mise.lock\nmise.toml");
    const head = git("rev-parse", "HEAD");

    await job();
    expect(git("rev-parse", "HEAD")).toBe(head);
    write("mise.toml", `# local edit\n${pin}`);
    await job(undefined, false);
    expect(read("mise.toml")).toBe(`# local edit\n${pin.replace("1.7.1", "1.8.0")}`);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("diff", "--cached")).toBe(staged);
    expect(read("notes")).toBe("working notes\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
