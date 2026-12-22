import type { Shows } from "./lens-reply.ts";

export type ReproductionFile = { path: string; text: string };
/** `emptied` is the build with the blamed file emptied, or restored if the build deleted it. */
export const proofSides = ["build", "start", "emptied"] as const;
export type ProofRun = {
  on: (typeof proofSides)[number];
  showed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  wallMs: number;
  output: string;
};
export const proofReasons = {
  proven: "Shown on this build and not on the unmodified start.",
  not_reproduced: "We reran the reproduction and this build didn't show the problem.",
  no_reproduction: "The judge gave no reproduction.",
  also_on_start: "The same thing happens on the unmodified start, so this build didn't cause it.",
  prints_its_own_result:
    "The reproduction contains the result it claims to show, so it proves nothing.",
  not_caused_by_cited_file:
    "It still happens with the blamed file taken out, so that code doesn't cause it.",
  unusable_reproduction:
    "The reproduction's files are missing, too large, not plain text or tied to the judge's own folders.",
  rerun_failed:
    "A rerun didn't start, crashed or ran out of time without an answer, so it settles nothing.",
  not_rerun: "The reproduction hasn't been rerun yet.",
} as const;
export type ProofReason = keyof typeof proofReasons;
export type ProofStatus = "proven" | "not_reproduced" | "not_proven";
export const proofStatus = (reason: ProofReason): ProofStatus =>
  reason === "proven" || reason === "not_reproduced" ? reason : "not_proven";

/** Slow claims are timed several times, because one slow run can be chance. */
export const buildRuns = (shows: Shows) => ("output" in shows ? 1 : 3);
export const runSeconds = 120;

const flat = (value: string) => value.replaceAll(/\s+/g, " ");
/** The runner decides this from what it saw. A script's own verdict has no meaning. */
export function showed(shows: Shows, run: Pick<ProofRun, "timedOut" | "wallMs" | "output">) {
  return "output" in shows
    ? flat(run.output).includes(flat(shows.output))
    : run.timedOut || run.wallMs > shows.slowerThanMs;
}
/** A script that spells out the symptom could print it without running any product code. */
function printsItsResult(shows: Shows, command: string, files: ReadonlyArray<ReproductionFile>) {
  return (
    "output" in shows &&
    [command, ...files.map((f) => f.text)].some((s) => flat(s).includes(flat(shows.output)))
  );
}
/** Why a reproduction isn't worth running, or null. */
export function reproductionFault(
  shows: Shows,
  command: string,
  files: ReadonlyArray<ReproductionFile> | null,
): ProofReason | null {
  // A command can stand alone, but nothing in it may point at the judge's own copies.
  if (!files || [command, ...files.map((f) => f.text)].some((s) => /\/work\b/.test(s))) {
    return "unusable_reproduction";
  }
  return printsItsResult(shows, command, files) ? "prints_its_own_result" : null;
}
/** A command that hung, couldn't start or was killed says nothing about the code. */
const settles = (run: ProofRun) =>
  run.showed ||
  (!run.timedOut && run.exitCode !== null && (run.exitCode < 125 || run.exitCode > 192));
/** The next run needed, or the verdict. Later runs only matter once the build has shown the problem. */
export function judgeProof(
  shows: Shows,
  runs: ReadonlyArray<ProofRun>,
): ProofReason | ProofRun["on"] {
  const on = (where: ProofRun["on"]) => runs.filter((r) => r.on === where);
  if (runs.some((r) => !settles(r))) {
    return "rerun_failed";
  }
  if (on("build").some((r) => !r.showed)) {
    return "not_reproduced";
  }
  if (on("build").length < buildRuns(shows)) {
    return "build";
  }
  const [start] = on("start");
  if (!start) {
    return "start";
  }
  if (start.showed) {
    return "also_on_start";
  }
  const [emptied] = on("emptied");
  if (!emptied) {
    return "emptied";
  }
  return emptied.showed ? "not_caused_by_cited_file" : "proven";
}
/** Whether a saved verdict is what its own runs say. */
export function proofHolds(
  shows: Shows,
  { reason, runs }: { reason: ProofReason; runs: ReadonlyArray<ProofRun> },
) {
  // These two are decided from the files, before anything runs.
  return reason === "unusable_reproduction" || reason === "prints_its_own_result"
    ? !runs.length
    : runs.every((r) => r.showed === showed(shows, r)) && judgeProof(shows, runs) === reason;
}
/** The end of the output, or the part with the symptom when that came earlier. */
export function savedOutput(shows: Shows, output: string) {
  const end = output.slice(-4096);
  const seen = { timedOut: false, wallMs: 0 };
  if (!("output" in shows) || showed(shows, { ...seen, output: end })) {
    return end;
  }
  const at = flat(output).indexOf(flat(shows.output));
  return at < 0 ? end : flat(output).slice(at, at + Math.max(4096, shows.output.length));
}
