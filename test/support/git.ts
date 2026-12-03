import { execFileSync } from "node:child_process";

/** Runs git to set up or inspect a test's repository: its standard output, trimmed; a failure throws. */
export function git(args: Array<string>, cwd?: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
