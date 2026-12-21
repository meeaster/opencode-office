// Runs inside a judge's container, bundled into one file. It applies the runner's own
// rules, so a judge can fix a slip before the session ends. Its answer has no authority.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { reproductionFault } from "../core/lens-proof.ts";
import { parseReply, quoted } from "../core/lens-reply.ts";
import type { Asked } from "../core/lens-reply.ts";

const read = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};
function reproduction(problem: string) {
  const dir = `/work/reproductions/${problem}`;
  return existsSync(dir)
    ? readdirSync(dir, { recursive: true, encoding: "utf8" }).flatMap((path) => {
        const text = read(`${dir}/${path}`);
        return text === undefined ? [] : [{ path, text }];
      })
    : [];
}
try {
  const asked: Asked = JSON.parse(readFileSync("/evals/asked.json", "utf8"));
  const reply = parseReply(JSON.parse(readFileSync("/work/reply.json", "utf8")), asked, (c) =>
    quoted(read(`/work/${c.in}/${c.path}`), c.quote),
  );
  const notes = reply.builds.flatMap((b) => [
    ...b.scores.flatMap((s) =>
      s.cites.flatMap((c) =>
        c.verified ? [] : [`${b.label} ${s.lens}: this quote isn't in ${c.path}: ${c.quote}`],
      ),
    ),
    ...b.problems.flatMap((p) => {
      const fault =
        p.reproduction &&
        reproductionFault(p.reproduction.shows, p.reproduction.command, reproduction(p.id));
      return [
        ...(p.quoteFound ? [] : [`${p.id}: this quote isn't in ${p.path}: ${p.quote}`]),
        ...(fault === "prints_its_own_result"
          ? [`${p.id}: the text in "shows" is written in the reproduction itself`]
          : fault
            ? [`${p.id}: use EVAL_REPO instead of naming /work`]
            : []),
      ];
    }),
  ]);
  process.stdout.write(
    ["The reply is valid.", ...(notes.length ? ["Worth fixing:", ...notes] : []), ""].join("\n"),
  );
} catch (error) {
  process.stdout.write(`Not valid yet. ${Error.isError(error) ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
