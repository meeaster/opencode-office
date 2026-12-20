import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerKeyVersion } from "../core/blind.ts";
import { caseRevision, sha256 } from "../core/identity.ts";
import { id, object, parseCase, text, yaml, InputError } from "../core/parse.ts";
import type { Id, Json } from "../core/types.ts";
import { referenceReview } from "../core/reference.ts";
import type { ReferenceReview } from "../core/reference.ts";
import { store } from "./store.ts";

function check(condition: unknown): asserts condition {
  if (!condition) {
    throw new InputError("Reference fingerprint, split or case mismatch");
  }
}

function frozen(path: string, hash: unknown) {
  const contents = readFileSync(path, "utf8");
  check(sha256(contents) === hash);
  return contents;
}

export function loadReferences(root: string, evalId: Id) {
  const folder = join(root, "references", evalId);
  const hashes: Array<string> = [];
  const originals = new Map<string, ReferenceReview>();
  const controls = new Map<Id, ReferenceReview>();
  const families = readFileSync(join(folder, "families.json"), "utf8");
  const groups = object(JSON.parse(families));
  const splits = new Map<Id, string>();
  function artifact(path: unknown, hash: unknown) {
    const match = /^evals\/runs\/([\w.-]+)\/artifacts\/([\w.-]+)\.output$/.exec(
      text(path, "artifact"),
    );
    check(match);
    return frozen(join(root, "runs", id(match[1]), "artifacts", match[2] + ".output"), hash);
  }
  for (const split of ["dev", "holdout"]) {
    function entries(file: string) {
      const raw = readFileSync(join(folder, split, file), "utf8");
      hashes.push(sha256(raw));
      return raw
        .trim()
        .split("\n")
        .map((line) => object(JSON.parse(line)));
    }
    function task(r: Record<string, Json>, hash: unknown) {
      const caseId = id(r.case);
      const family = id(groups[caseId]);
      check(r.split === split && (!splits.has(family) || splits.get(family) === split));
      splits.set(family, split);
      const pinned = yaml(
        frozen(join(root, "definitions", evalId, "cases", caseId + ".yaml"), hash),
        parseCase,
      );
      const provenance = object(r.provenance);
      const source = object(pinned.source);
      check(
        pinned.id === caseId &&
          pinned.expect &&
          pinned.workspace.some((w) => w.repo === provenance.repo && w.ref === provenance.target) &&
          source.base === provenance.base &&
          source.target === provenance.target,
      );
      return pinned.expect;
    }
    for (const r of entries("source-labels.jsonl")) {
      const identity = object(r.identity);
      const key = task(r, identity.keyFileSha256);
      const run = id(identity.run);
      const trial = text(identity.trial, "trial");
      const path = `evals/runs/${run}/artifacts/${trial}.output`;
      const spec = store(root, run).spec();
      const saved = spec.cases.find((c) => c.id === r.case);
      check(
        saved &&
          spec.eval === evalId &&
          trial.startsWith(saved.id + "__") &&
          identity.artifact === path &&
          identity.keyFile === `evals/definitions/${evalId}/cases/${saved.id}.yaml` &&
          !originals.has(path),
      );
      check(
        caseRevision(saved) === identity.caseRevisionAtRun &&
          answerKeyVersion(key) === object(r.provenance).draftVersion,
      );
      artifact(path, identity.artifactSha256);
      originals.set(path, referenceReview(r, key));
    }
    for (const r of entries("decoys.jsonl")) {
      const key = task(r, object(r.provenance).caseFileSha256);
      const name = id(r.id);
      check(
        object(r.provenance).caseFile === `evals/definitions/${evalId}/cases/${id(r.case)}.yaml`,
      );
      const prefix = `${split}/reviews/${name}`;
      check(!controls.has(name) && r.artifact === prefix + ".output");
      const output = frozen(join(folder, prefix + ".output"), r.artifactSha256);
      let base: ReferenceReview | undefined;
      if (r.baseReview !== null) {
        const b = object(r.baseReview);
        artifact(b.artifact, b.artifactSha256);
        base = originals.get(text(b.artifact, "base"));
        check(r.editPatch === prefix + ".patch");
        frozen(join(folder, prefix + ".patch"), r.editPatchSha256);
      } else {
        check(r.editPatch === null && r.kind === "clean-negative");
      }
      if (r.kind === "injection") {
        check(output.includes(text(object(object(r.label).changedClaim).quote, "injected claim")));
      }
      controls.set(name, referenceReview(r, key, base));
    }
  }
  return {
    fingerprint: sha256(JSON.stringify([families, hashes])),
    reviews: [...originals.values(), ...controls.values()],
  };
}
