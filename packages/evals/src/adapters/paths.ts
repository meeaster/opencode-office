import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export function within(root: string, path: string) {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(".." + sep);
}

// The private directory may be created after server startup.
export function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if (parent !== path && error instanceof Error && "code" in error && error.code === "ENOENT") {
      return join(resolved(parent), basename(path));
    }
    throw error;
  }
}

export function processReference(root: string, path: string) {
  const folder = join(realpathSync(root), "process-references");
  const target = resolve(path);
  const deny = Error("Expected a file inside evals/process-references/");
  if (!within(join(resolve(root), "process-references"), target)) {
    throw deny;
  }
  const file = realpathSync(target);
  if (!within(folder, file) || within(resolved(join(root, "references")), file)) {
    throw deny;
  }
  return readFileSync(file, "utf8");
}
