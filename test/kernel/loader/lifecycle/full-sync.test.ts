import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedSelection, selectionFile } from "../../../../src/loader/installed/paths.ts";
import { selectionText } from "../../../../src/loader/installed/reader.ts";
import { fullSyncStep, runFullSync } from "../../../../src/loader/lifecycle/full-sync.ts";
import { silentStage } from "../../../../src/report/index.ts";
import { run } from "../../../support/effect.ts";
import { readOffice } from "../../../support/office.ts";

test("full sync refuses work when the office selection differs from the installed set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-full-sync-"));

  try {
    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{name: skills}]\n");
    mkdirSync(join(dir, ".office"));
    writeFileSync(join(dir, ".office/selection.json"), "[]");
    const messages: Array<string> = [];

    await run(runFullSync(await readOffice(dir), false, event => Effect.sync(() => {
      if (event.type === "problem") {
        messages.push(event.text);
      }
    })));
    expect(messages).toEqual(["office.yaml's packages changed after this sync applied its package set, so no package's full-sync work ran; run office sync again"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("full sync starts no worker when another sync has installed a set under the same pins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-full-sync-"));

  try {
    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
    mkdirSync(join(dir, ".office"));
    writeFileSync(selectionFile(dir), "[]");
    const applied = await run(installedSelection(dir));

    if (applied === undefined) {
      throw new Error("missing fixture selection");
    }
    const incoming = join(dir, ".office/selection.new");
    writeFileSync(incoming, "[]");
    renameSync(incoming, selectionFile(dir));

    expect(await run(fullSyncStep(await readOffice(dir), { selection: applied, fullSync: true }, silentStage, 0))).toEqual([
      { failure: "FAILED packages' full-sync work: another sync replaced this sync's package set before it ran; run office sync again" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a full sync starts no reader for a set without full-sync work while office.yaml still selects it, and one that reports a changed office.yaml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "office-full-sync-"));

  try {
    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\npackages: [{name: skills}]\n");
    mkdirSync(join(dir, ".office"));
    const office = await readOffice(dir);
    writeFileSync(selectionFile(dir), selectionText(office));
    const applied = await run(installedSelection(dir));

    if (applied === undefined) {
      throw new Error("missing fixture selection");
    }
    // A reader would fail here: no package of the selection is installed.
    expect(await run(fullSyncStep(office, { selection: applied, fullSync: false }, silentStage, 0))).toEqual([]);

    writeFileSync(join(dir, "office.yaml"), "name: test\nopencode: { mode: host, url: http://127.0.0.1:49374 }\n");
    expect(await run(fullSyncStep(office, { selection: applied, fullSync: false }, silentStage, 0))).toEqual([
      { failure: "FAILED office.yaml's packages changed after this sync applied its package set, so no package's full-sync work ran; run office sync again" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
