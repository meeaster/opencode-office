import { homedir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem } from "effect";
import { opencode } from "@office/opencode";
import { Package } from "@office/sdk";
import { seeds } from "@office/seeds";
import { approvalKey, folder, parseWorkflow } from "./workflow.ts";

// The skill folders OpenCode reads in the office and the user's home, and the packages' skills/. A
// plugin can register a skill from anywhere, so this finds the usual places, not every skill.
const skillFolders = (office: string) => [
  ...[office, join(homedir(), ".config/opencode")].flatMap(dir => [join(dir, ".opencode/skill"), join(dir, ".opencode/skills"), join(dir, "skill"), join(dir, "skills")]),
  ...[office, homedir()].flatMap(dir => [join(dir, ".claude/skills"), join(dir, ".agents/skills")]),
];

/** The skill IDs in `dir`: `<id>/SKILL.md` and `<id>.md`. */
const skillIds = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
  const ids: Array<string> = [];

  for (const name of names) {
    if (name.endsWith(".md") && name !== "SKILL.md") ids.push(name.slice(0, -3));
    else if (yield* fs.exists(join(dir, name, "SKILL.md")).pipe(Effect.orElseSucceed(() => false))) ids.push(name);
  }

  return ids;
});

const otherSkills = Effect.fnUntraced(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;
  const packageFolders: Array<string> = [];

  for (const parent of [join(office, "packages"), join(office, ".office/packages")]) {
    for (const name of yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []))) packageFolders.push(join(parent, name, "skills"));
  }
  const found = new Map<string, string>();

  for (const dir of [...skillFolders(office), ...packageFolders]) {
    for (const id of yield* skillIds(dir)) if (!found.has(id)) found.set(id, dir);
  }

  return found;
});

const problems = Effect.fnUntraced(function* (office: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = join(office, folder);
  const others = yield* otherSkills(office);
  const warnings: Array<string> = [];

  for (const id of (yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []))).toSorted()) {
    const path = join(root, id, "SKILL.md");

    if (id.startsWith(".") || !(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) continue;
    const workflow = parseWorkflow(id, yield* fs.readFileString(path).pipe(Effect.orElseSucceed(() => "")));
    const where = `${folder}/${id}/SKILL.md`;
    const clash = others.get(id);

    if (clash !== undefined) warnings.push(`${where}: the ID ${id} is also a skill in ${clash}; the other skill is used and the workflow isn't. Rename the workflow's folder`);
    if (workflow.unreadable !== undefined) warnings.push(`${where}: its frontmatter doesn't parse (${workflow.unreadable})`);
    else if (workflow.description === undefined) warnings.push(`${where} has no description, so workflow_search can't match it`);
    if (workflow.unknownApproval !== undefined) warnings.push(`${where}: metadata.${approvalKey} is ${JSON.stringify(workflow.unknownApproval)}, not ask or allow; loading it asks`);
  }

  return warnings.map(message => ({ level: "warning" as const, message }));
});

export default Package.define({
  setup: ctx => Effect.gen(function* () {
    yield* opencode.plugins.add(ctx, { directory: "plugin" });
    yield* seeds.add(ctx, { destination: folder, source: `seed/${folder}` });
  }),
  check: ({ office }) => problems(office.dir),
});