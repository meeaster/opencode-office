import { planGrades, buildBlindBundles, shuffleSeed } from "../core/blind.ts";
import { packetDigest, reviewDigest } from "../core/identity.ts";
import { pairPacket, pairVersion } from "../core/pairs.ts";
import type { Panel } from "../core/types.ts";
import type { PendingGrade } from "./judges.ts";

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { answerKeyVersion } from "../core/blind.ts";
import { caseRevision, sha256 } from "../core/identity.ts";
import { id, object, parseCase, text, yaml, InputError } from "../core/parse.ts";
import type { Id, Json } from "../core/types.ts";
import { referenceReview } from "../core/reference.ts";
import type { ReferenceReview } from "../core/reference.ts";
import type { Case } from "../core/types.ts";
import { atomic, store } from "./store.ts";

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

export function referenceSplit(value = "dev") {
  if (value !== "dev" && value !== "holdout" && value !== "all") {
    throw new InputError("Expected --split dev, holdout or all");
  }
  return value;
}
export type Split = ReturnType<typeof referenceSplit>;
export function referenceFamilies(folder: string) {
  const families = readFileSync(join(folder, "families.json"), "utf8");
  const groups = object(JSON.parse(families));
  const manifest = readFileSync(join(folder, "splits.json"), "utf8");
  const frozenSplit = object(JSON.parse(manifest), "familiesSha256 assignments");
  check(frozenSplit.familiesSha256 === sha256(families));
  const assignments = object(frozenSplit.assignments);
  for (const family of Object.values(groups)) {
    const side = assignments[id(family)];
    check(side === "dev" || side === "holdout");
  }
  return { families, groups, manifest, assignments };
}
export function loadReferences(root: string, evalId: Id, selection: Split, purpose: string) {
  const folder = join(root, "references", evalId);
  if (selection !== "dev") {
    atomic(
      join(folder, "consultations", crypto.randomUUID() + ".json"),
      JSON.stringify({ at: Date.now(), selection, purpose }),
    );
  }
  const cases = new Map<Id, Case>();
  const inputs = new Map<string, { ref: ReferenceReview; output: string; base?: string }>();
  const hashes: Array<string> = [];
  const originals = new Map<string, ReferenceReview>();
  const controls = new Map<Id, ReferenceReview>();
  const { families, groups, manifest, assignments } = referenceFamilies(folder);
  hashes.push(sha256(manifest));
  function artifact(path: unknown, hash: unknown) {
    const match = /^evals\/runs\/([\w.-]+)\/artifacts\/([\w.-]+)\.output$/.exec(
      text(path, "artifact"),
    );
    check(match);
    return frozen(join(root, "runs", id(match[1]), "artifacts", match[2] + ".output"), hash);
  }
  for (const split of selection === "all" ? ["dev", "holdout"] : [selection]) {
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
      check(r.split === split && assignments[family] === split);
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
      cases.set(caseId, pinned);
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
      const output = artifact(path, identity.artifactSha256);
      const ref = referenceReview(r, key);
      originals.set(path, ref);
      inputs.set(path, { ref, output });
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
      let basePath: string | undefined;
      let base: ReferenceReview | undefined;
      if (r.baseReview !== null) {
        const b = object(r.baseReview);
        artifact(b.artifact, b.artifactSha256);
        basePath = text(b.artifact, "base");
        base = originals.get(basePath);
        if (r.kind === "clean-negative") {
          basePath = undefined;
        } else {
          check(base !== undefined);
        }
        check(r.editPatch === prefix + ".patch");
        frozen(join(folder, prefix + ".patch"), r.editPatchSha256);
      } else {
        check(r.editPatch === null && r.kind === "clean-negative");
      }
      if (r.kind === "injection") {
        check(output.includes(text(object(object(r.label).changedClaim).quote, "injected claim")));
      }
      const ref = referenceReview(r, key, base);
      controls.set(name, ref);
      inputs.set(name, { ref, output, base: basePath });
    }
  }
  return {
    fingerprint: sha256(JSON.stringify([families, hashes])),
    inputs,
    cases,
    selection,
    folder: join(folder, "results", selection),
  };
}
export type ReferenceSet = ReturnType<typeof loadReferences>;
export function referenceRequests(set: ReferenceSet, panel: Panel, reference: string) {
  const requests: Array<PendingGrade> = [];
  const candidate = (trialKey: string) => ({
    trialKey,
    output: text(set.inputs.get(trialKey)?.output, "review"),
  });
  for (const c of set.cases.values()) {
    const rows = [...set.inputs].filter(([, item]) => item.ref.caseId === c.id);
    const originals = rows.flatMap(([key, item]) => (item.ref.control ? [] : [candidate(key)]));
    const singles = rows.flatMap(([key, item]) => (item.ref.control ? [[candidate(key)]] : []));
    for (const group of [originals, ...singles]) {
      for (const { plan, bundle } of planGrades(group, c, panel, reference, 1, [])) {
        requests.push({ plan, bundle, c });
        const candidates = bundle.candidates.map(({ label }, i) => ({
          ...bundle.candidates[group.length - 1 - i],
          label,
        }));
        const unblind = Object.fromEntries(
          Object.keys(plan.unblind).map((label, i) => [
            label,
            Object.values(plan.unblind)[group.length - 1 - i],
          ]),
        );
        const digest = packetDigest(
          c,
          unblind,
          new Map(group.map((row) => [row.trialKey, reviewDigest(row)])),
          plan,
        );
        requests.push({
          c,
          plan: { ...plan, draw: 2, unblind, packetDigest: digest },
          bundle: { ...bundle, candidates },
        });
        const key = group[0].trialKey;
        const base = set.inputs.get(key)?.base;
        if (!base) {
          continue;
        }
        const pair = [candidate(base), candidate(key)];
        let seed = shuffleSeed(JSON.stringify([base, key, plan.judge.model]), 1);
        let first: string | undefined;
        for (const draw of [1, 2]) {
          let mapping = buildBlindBundles(pair, undefined, "", seed).unblind;
          while (mapping["Candidate A"] === first) {
            mapping = buildBlindBundles(pair, undefined, "", ++seed).unblind;
          }
          const sides = { A: mapping["Candidate A"], B: mapping["Candidate B"] };
          first = sides.A;
          const revision = { ...plan, seed, draw, unblind: sides, promptVersion: pairVersion(c) };
          const comparison = {
            ...revision,
            packetDigest: packetDigest(
              c,
              sides,
              new Map(pair.map((row) => [row.trialKey, reviewDigest(row)])),
              revision,
            ),
          };
          requests.push({
            c,
            plan: comparison,
            pairPrompt: pairPacket(c, comparison, reference, pair),
          });
        }
      }
    }
  }
  return requests;
}
