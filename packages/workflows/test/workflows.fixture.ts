import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const scratch: Array<string> = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

export function temporary() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "workflows-package-")));

  scratch.push(dir);

  return dir;
}

export function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export const workflow = (description: string | undefined, approval?: string) =>
  ["---", ...(description === undefined ? [] : [`description: ${description}`]), ...(approval === undefined ? [] : ["metadata:", `  office/approval: ${approval}`]), "---", "Steps.", ""].join("\n");
