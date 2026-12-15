import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claudeNote } from "../../../../src/commands/check/claude.ts";
import { run } from "../../../support/effect.ts";

const claudeNoteFor = (names: Array<string>, path: string) => run(claudeNote(names.map(name => ({ name })), path));

test("a claude on PATH in an office that doesn't select the claude package gets a note naming the entry that brings the instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-note-"));
  const empty = join(dir, "empty bin");
  const tools = join(dir, "tool bin");
  const claude = join(tools, "claude");

  try {
    mkdirSync(empty);
    mkdirSync(tools);
    writeFileSync(claude, "not executable\n");
    expect(await claudeNoteFor([], `${empty}:${tools}`)).toBeUndefined();

    chmodSync(claude, 0o755);
    expect(await claudeNoteFor([], `${empty}:${tools}`)).toBe(`Claude Code is on PATH (${claude}), and Claude Code sessions here get none of the office's instructions; \`yield* Claude()\` in office.ts brings them`);
    expect(await claudeNoteFor(["claude"], `${empty}:${tools}`)).toBeUndefined();
    expect(await claudeNoteFor([], empty)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
