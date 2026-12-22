import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseBuildRecord } from "../core/builds.ts";
import type { BuildRecord } from "../core/builds.ts";
import { parseLensSession } from "../core/lens-sessions.ts";
import { trialKey } from "../core/matrix.ts";
import { object, parseTrial, text } from "../core/parse.ts";
import type { Id, Trial } from "../core/types.ts";
import { saveSessionRecord } from "./lenses.ts";
import type { SessionRecord } from "./lenses.ts";
import { ownerGone, ownerMarker } from "./lifecycle.ts";
import { atomic, files, listRuns, store } from "./store.ts";

const folder = (root: string, run: Id) => join(root, "runs", run, "open");

/**
 * What to record if this runner is killed. It's written before the paid work starts, because
 * nothing can be written afterwards. The returned function withdraws it.
 */
export function openAttempt(
  root: string,
  run: Id,
  record: { trial: Trial; build: BuildRecord } | { session: SessionRecord },
) {
  const path = join(folder(root, run), `${crypto.randomUUID()}.json`);
  atomic(path, JSON.stringify({ owner: ownerMarker(), ...record }, null, 2));
  return () => rmSync(path, { force: true });
}

/** Turn the attempts of killed runners into ordinary interrupted ones. Live runs keep theirs. */
export function recordKilled(root: string) {
  const found: Array<string> = [];
  for (const run of listRuns(root)) {
    for (const file of files(folder(root, run), ".json")) {
      const path = join(folder(root, run), file);
      let saved: ReturnType<typeof object>;
      try {
        saved = object(JSON.parse(readFileSync(path, "utf8")));
        if (!ownerGone(text(saved.owner, "owner"))) {
          continue;
        }
      } catch (error) {
        if (Error.isError(error) && "code" in error && error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      if (saved.session === undefined) {
        const storage = store(root, run);
        const trial = parseTrial(saved.trial),
          build = parseBuildRecord(saved.build);
        const later = <T extends { createdAt?: number | null }>(row: T) =>
          (row.createdAt ?? 0) >= build.createdAt;
        // A runner killed just after saving left both.
        if (!storage.builds().some((b) => b.build.trialKey === build.trialKey && later(b.build))) {
          storage.saveBuild(build);
        }
        const same = storage.trials().find((t) => trialKey(t) === build.trialKey);
        if (!same || !later(same)) {
          storage.saveTrial(trial, []);
        }
        found.push(`${run} ${build.trialKey}`);
      } else {
        const { key, data } = object(saved.session, "key data");
        const body = text(data, "session");
        const session = parseLensSession(JSON.parse(body));
        saveSessionRecord(root, run, { key: text(key, "key"), data: body });
        found.push(`${run} ${session.judge.model}`);
      }
      rmSync(path, { force: true });
    }
  }
  return found;
}
