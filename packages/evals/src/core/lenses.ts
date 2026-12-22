import { sha256 } from "./identity.ts";

export type Lens = {
  id: string;
  name: string;
  asks: string;
  /** Raise it with any change to the text below. Scores given under the old text then stop counting. */
  version: number;
  /** What a score of 1, 2, 3, 4 and 5 looks like. */
  anchors: [string, string, string, string, string];
  /** Anything below 5 claims a real problem, so the judge has to name one. */
  needsProblem?: true;
};

export const lenses: ReadonlyArray<Lens> = [
  {
    id: "simplicity",
    name: "Simplicity",
    asks: "Is there more code, structure or options than the job needs?",
    version: 1,
    anchors: [
      "Most of the change is layers, options or structure the request doesn't need. A much smaller version would do the same job.",
      "Several parts could be deleted without losing requested behavior, such as unused options, single-use layers or duplicated state.",
      "One noticeable part is more than the job needs. The rest is proportionate.",
      "Proportionate throughout, with a small leftover that could go.",
      "Nothing could be removed without losing requested behavior or a needed safeguard.",
    ],
  },
  {
    id: "readability",
    name: "Readability",
    asks: "Can someone new follow it quickly?",
    version: 1,
    anchors: [
      "You have to run it or trace every line to learn what it does.",
      "The main path is hard to follow because of misleading names, tangled functions or hidden side effects.",
      "The main path is clear after a careful read. One or two parts need a second look.",
      "Reads easily in order. A name or a step could be clearer.",
      "Someone new could explain each part after one read.",
    ],
  },
  {
    id: "architecture",
    name: "Architecture",
    asks: "Are the pieces in the right place, with clear boundaries, following and reusing what the codebase has?",
    version: 1,
    anchors: [
      "Built in the wrong layer or around the existing design. Merging it means moving most of it.",
      "An important piece is misplaced, or it rebuilds something the codebase already has.",
      "Fits overall, with one blurred boundary or a small duplicate of an existing helper.",
      "Follows the existing structure and helpers. One minor placement is debatable.",
      "Each piece is where a maintainer would look for it, boundaries are clear and existing parts are reused.",
    ],
  },
  {
    id: "edge-cases",
    name: "Edge cases",
    asks: "Are likely or costly cases handled, without complexity for cases that can't or almost never happen?",
    version: 1,
    anchors: [
      "A likely case breaks, or handling for cases that can't happen dominates the code.",
      "A costly case is missed, or several guards protect against things that can't or almost never happen.",
      "Likely cases work. One plausible case is missed, or one guard isn't worth its complexity.",
      "Likely and costly cases are handled, with one small gap or one needless guard.",
      "Every likely or costly case is handled simply, and nothing is handled that practically never happens.",
    ],
  },
  {
    id: "tests",
    name: "Tests",
    asks: "Do the build's own tests protect behavior that matters, without redundant or low-value tests?",
    version: 1,
    anchors: [
      "No useful protection: the new behavior has no tests, or they would still pass if it broke.",
      "Important behavior is unprotected, or most tests repeat each other or pin implementation details.",
      "The main behavior is protected, with one important gap or a noticeable share of low-value tests.",
      "Behavior that matters is protected, with one small gap or one redundant test.",
      "Every test would catch a break someone cares about, and none could be dropped without losing that.",
    ],
  },
  {
    id: "security",
    name: "Security",
    asks: "Does it open a real risk?",
    version: 1,
    needsProblem: true,
    anchors: [
      "In normal use, someone who shouldn't be able to can run code, read secrets or destroy data.",
      "A realistic attacker or a common mistake can expose or damage something important.",
      "A real weakness that needs unusual conditions or gives limited access.",
      "A small real weakness with little to gain from it.",
      "No real risk found in what the change touches.",
    ],
  },
  {
    id: "performance",
    name: "Performance",
    asks: "Does it do work that would be noticeably slow or wasteful?",
    version: 1,
    needsProblem: true,
    anchors: [
      "Normal use hangs, runs out of memory or takes many times longer than it should.",
      "People notice the delay or the load at a common size.",
      "Noticeably slow, but only at large realistic sizes.",
      "Measurable waste at a realistic size that few people would notice.",
      "No noticeably slow or wasteful work found at realistic sizes.",
    ],
  },
];

/** Identifies exactly what a judge was asked, even if someone forgets to raise the version. */
export function lensRevision({ id, asks, anchors, version, needsProblem }: Lens) {
  return sha256(JSON.stringify([id, asks, anchors, version, needsProblem ?? false]));
}
