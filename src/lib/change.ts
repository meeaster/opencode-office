import { Schema } from "effect";

const Failure = Schema.Struct({ failure: Schema.String });

const isFailureLine = Schema.is(Failure);

export const Change = Schema.Union([Schema.String, Failure]);

export type Change = typeof Change.Type;

export function failure(text: string) {
  return { failure: text };
}

export function isFailure(change: Change): change is typeof Failure.Type {
  return isFailureLine(change);
}

export function changeText(change: Change) {
  return isFailure(change) ? change.failure : change;
}
