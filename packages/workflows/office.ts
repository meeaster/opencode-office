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

/** The skill IDs in `dir`, as OpenCode names them: `<id>.md` at its top, and the folder of each `SKILL.md` at any depth. */
const skillIds = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* fs.readDirectory(dir, { recursive: true }).pipe(Effect.orElseSucceed(() => []));

  return paths.flatMap(path => {
    const parts = path.split("/");
    const last = parts.at(-1) ?? "";

    if (last === "SKILL.md" && parts.length > 1) return [parts.at(-2) ?? ""];

    return parts.length === 1 && last.endsWith(".md") ? [last.slice(0, -3)] : [];
  });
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

    if (clash !== undefined) warnings.push(`${where}: the ID ${id} is also a skill in ${clash}; the workflow is left out when OpenCode registers that skill first. Rename the workflow's folder`);
    if (workflow.unreadable !== undefined) warnings.push(`${where}: its frontmatter doesn't parse (${workflow.unreadable})`);
    else if (workflow.description === undefined) warnings.push(`${where} has no description, so workflow_search can match it only by its ID and name`);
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