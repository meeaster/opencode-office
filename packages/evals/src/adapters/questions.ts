import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { InputError, parseCase, parseVariant, parsePanel, yaml, unique } from "../core/parse.ts";
import type { Id } from "../core/types.ts";
import { parseQuestion } from "../core/question-schema.ts";
import { evaluateQuestion } from "../core/questions.ts";
import { listRuns, loadRuns } from "./store.ts";

function files(folder: string, ext: string) {
  return existsSync(folder)
    ? readdirSync(folder, { withFileTypes: true })
        .flatMap((e) => (e.isFile() && e.name.endsWith(ext) ? [e.name] : []))
        .sort()
    : [];
}
function definitions<T extends { id: Id }>(folder: string, parse: (value: unknown) => T) {
  return unique(
    files(folder, ".yaml").map((f) => yaml(readFileSync(join(folder, f), "utf8"), parse)),
    (v) => v.id,
  );
}
export function suiteCases(root: string, suite: Id) {
  return definitions(join(root, "suites", suite, "cases"), parseCase);
}
export function questions(root: string, target?: Id) {
  const folder = join(root, "questions");
  return files(folder, ".md").flatMap((file) => {
    if (file === "README.md" || (target && file !== `${target}.md`)) {
      return [];
    }
    const q = parseQuestion(readFileSync(join(folder, file), "utf8"));
    if (file !== `${q.id}.md`) {
      throw new InputError(`Question id mismatch: ${file}`);
    }
    return [q];
  });
}
export function questionDetails(root: string, target?: Id) {
  const selected = questions(root, target);
  if (!selected.length) {
    return [];
  }
  const runs = loadRuns(root, listRuns(root));
  const variants = definitions(join(root, "variants"), parseVariant);
  const panels = definitions(join(root, "panels"), parsePanel);
  return selected.map((q) =>
    evaluateQuestion(q, runs, { variants, panels, cases: suiteCases(root, q.selector.suite) }),
  );
}
