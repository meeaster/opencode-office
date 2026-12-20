import type { Case, GradePlan } from "./types.ts";

export function sha256(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

export function caseOrder<T extends string>(evalId: string, ids: Iterable<T>) {
  return [...ids]
    .map((id) => ({ id, rank: sha256(evalId + "/" + id) }))
    .sort((a, b) => a.rank.localeCompare(b.rank))
    .map((c) => c.id);
}

export function caseRevision(c: Case) {
  return sha256(JSON.stringify([c.id, c.prompt, c.workspace, c.source, c.packets]));
}

export function reviewDigest({ output, diff }: { output: string; diff?: string }) {
  return sha256(JSON.stringify([output, diff]));
}

// Bind the original bundle, even when only some candidates are pending next time.
export function packetDigest(
  task: Case,
  unblind: Record<string, string>,
  reviews: ReadonlyMap<string, string>,
  revision: Pick<GradePlan, "processRef" | "answerKeyVersion" | "promptVersion">,
) {
  return sha256(
    JSON.stringify([
      caseRevision(task),
      revision.promptVersion,
      revision.answerKeyVersion,
      revision.processRef,
      Object.entries(unblind)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, key]) => [label, key, reviews.get(key)]),
    ]),
  );
}
