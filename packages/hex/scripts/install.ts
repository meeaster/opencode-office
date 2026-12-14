// Copies the package's launcher to ~/.local/bin/hex, so people and Hex's own skills run `hex` in
// WSL. The package's mise fragment runs this when the file is missing (its postinstall hook) or on
// demand (`mise run hex:install`), which also refreshes a copy an earlier package wrote.
//
// It runs with nothing but Bun. Usage: bun install.ts
import { chmodSync, copyFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const folder = join(homedir(), ".local/bin");
const staged = join(folder, ".hex.office-install");

mkdirSync(folder, { recursive: true });
copyFileSync(join(import.meta.dir, "../bin/hex"), staged);
chmodSync(staged, 0o755);
renameSync(staged, join(folder, "hex"));