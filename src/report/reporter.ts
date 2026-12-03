// The one interface `office setup`, `office sync` and `office up` report progress through. The
// command decides what happens and what it means; a renderer decides only how it looks: live rows
// on a terminal (src/report/terminal.ts), plain lines otherwise (src/report/plain.ts).
import { Effect } from "effect";

/** A question for the person at the terminal. Only an interactive reporter asks one. */
export type Question =
  | { kind: "confirm"; message: string; initial?: boolean }
  | { kind: "select"; message: string; options: Array<{ value: string; label: string; hint?: string }> }
  | { kind: "text"; message: string; validate?: (value: string) => string | undefined };

export type Answer<Q extends Question> = Q extends { kind: "confirm" } ? boolean : string;

export interface Reporter {
  /** True when questions open prompts. Without a terminal nothing ever prompts. */
  readonly interactive: boolean;
  /** The stage running now, if any. */
  readonly active: Stage | undefined;
  begin(context: string): Effect.Effect<void>;
  /**
   * `title` is what a person reads; `key` prefixes plain lines. A stage's first subprocess line
   * turns its spinner into the last few lines on a terminal.
   */
  stage(title: string, options: { key: string }): Effect.Effect<Stage>;
  /**
   * Puts `question`. Cancelling the prompt says the command stopped at the user's request and
   * interrupts the fiber: the command ends there, with status 130.
   */
  ask<Q extends Question>(question: Q): Effect.Effect<Answer<Q>>;
  /** Something said outside any stage. */
  note(text: string): Effect.Effect<void>;
  /** The command succeeded: closing next steps, the things only the user can do. */
  finish(steps: Array<NextStep>): Effect.Effect<void>;
  /** The command stopped: what to fix, and that rerunning continues. */
  stopped(reason: string): Effect.Effect<void>;
  /** The user interrupted the command (Ctrl+C) or it was told to end (SIGTERM). */
  interrupted(): Effect.Effect<void>;
}

export interface Stage {
  /** What the stage is doing now; replaces the previous detail. */
  detail(text: string): Effect.Effect<void>;
  /** One line of a subprocess's output. */
  output(line: string): Effect.Effect<void>;
  /** A named piece of work inside the stage, such as cloning one reference; several may run at once. */
  part(name: string, doing: string): Effect.Effect<Part>;
  /** How many parts the stage will run, for a count while they do. */
  expect(parts: number): Effect.Effect<void>;
  /** Something said once, not a warning (for example a change sync made). */
  note(text: string): Effect.Effect<void>;
  /** Something the user should know that doesn't stop the stage. */
  warn(text: string): Effect.Effect<void>;
  /** A problem the stage reports and goes on past, such as a sync line that starts with FAILED. */
  error(text: string): Effect.Effect<void>;
  /**
   * Hands the terminal to `body`, such as a browser login, sudo's password prompt or office
   * check's own lines: the live display pauses until it ends.
   */
  inherit<A, E, R>(what: string, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  done(summary?: string): Effect.Effect<void>;
  fail(reason?: string): Effect.Effect<void>;
}

export interface Part {
  output(line: string): Effect.Effect<void>;
  done(summary?: string): Effect.Effect<void>;
  fail(reason: string): Effect.Effect<void>;
}

/** A closing group of things only the user can do: each a label and, usually, a command or URL. */
export type NextStep = { title: string; items: Array<{ label: string; value?: string }> };

export function elapsed(ms: number): string {
  const seconds = Math.round(ms / 1000);

  if (seconds < 1) {
    return "";
  }

  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/**
 * A failed part's reason as one line, and the evidence to show under it: the part's own last
 * output lines, then any line of the reason that output doesn't already hold (git's error is both).
 */
export function partFailure(reason: string, own: Array<string>) {
  const [first = "", ...rest] = reason.split("\n");
  const extra = rest.map((line) => line.trim()).filter((line) => line !== "" && !own.some((seen) => seen.trim() === line));

  return { reason: first, evidence: [...own, ...extra] };
}

const silentPart: Part = { output: () => Effect.void, done: () => Effect.void, fail: () => Effect.void };

/** A stage that reports nothing, for callers without a reporter (tests, `office init`). */
export const silentStage: Stage = {
  detail: () => Effect.void,
  output: () => Effect.void,
  part: () => Effect.succeed(silentPart),
  expect: () => Effect.void,
  note: () => Effect.void,
  warn: () => Effect.void,
  error: () => Effect.void,
  inherit: (_what, body) => body,
  done: () => Effect.void,
  fail: () => Effect.void,
};

// CSI and OSC sequences, then any other control character but tab.
const control = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * Splits subprocess output into display lines: on newlines and on the carriage returns progress
 * meters (git's, Docker's) separate their updates with, without escape codes, blank lines dropped.
 * The live rows count characters as width, so an escape code would break their erasing.
 */
export function displayLines(text: string): Array<string> {
  return text.split(/\r\n|\r|\n/).map((line) => line.replaceAll(control, "").trimEnd()).filter((line) => line.trim() !== "");
}
