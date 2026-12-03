// The renderer without a terminal: agents, cron and pipes. One line per event, `key: message`, no
// escape codes, never a prompt. Subprocess output is kept back and shown only when its work fails
// (its last lines), unless `verbose` prints every line as it comes.
import { Console, Effect } from "effect";

import { elapsed, partFailure } from "./reporter.ts";
import type { Answer, NextStep, Part, Question, Reporter, Stage } from "./reporter.ts";

/** How many of a failed subprocess's last lines are shown. */
const tailLength = 12;

type Write = (line: string) => Effect.Effect<void>;

export class PlainReporter implements Reporter {
  readonly interactive = false;
  active: Stage | undefined;
  private started = performance.now();

  constructor(
    private readonly command: string,
    private readonly verbose: boolean,
    private readonly write: Write = Console.log,
    private readonly writeError: Write = Console.error,
  ) {}

  begin(context: string) {
    return Effect.suspend(() => {
      this.started = performance.now();

      return this.write(`${this.command}: ${context}`);
    });
  }

  stage(_title: string, { key }: { key: string }) {
    return Effect.sync(() => this.makeStage(key));
  }

  private makeStage(key: string): Stage {
    // A multi-line message keeps its prefix on every line.
    const say = (text: string) => Effect.forEach(text.split("\n"), line => this.write(`${key}: ${line}`), { discard: true });

    const tail: Array<string> = [];

    const keep = (line: string) => Effect.suspend(() => {
      if (this.verbose) {
        return say(`| ${line}`);
      }
      tail.push(line);

      if (tail.length > tailLength) {
        tail.shift();
      }

      return Effect.void;
    });

    const start = performance.now();
    const took = (from: number) => (elapsed(performance.now() - from) ? ` (${elapsed(performance.now() - from)})` : "");

    const end = () => {
      if (this.active === stage) {
        this.active = undefined;
      }
    };

    const part = (name: string, doing: string): Part => {
      const partStart = performance.now();
      const own: Array<string> = [];

      return {
        output: (line) => Effect.suspend(() => {
          if (this.verbose) {
            return say(`| ${name}: ${line}`);
          }
          own.push(line);

          if (own.length > tailLength) {
            own.shift();
          }

          return Effect.void;
        }),
        done: (summary) => Effect.suspend(() => say(`${name}: ${summary ?? "done"}${took(partStart)}`)),
        fail: (why) => Effect.suspend(() => {
          const { reason, evidence } = partFailure(why, this.verbose ? [] : own);

          return Effect.andThen(say(`${name}: FAILED: ${reason}`), Effect.forEach(evidence, line => say(`| ${name}: ${line}`), { discard: true }));
        }),
      };
    };

    const stage: Stage = {
      detail: say,
      output: keep,
      part: (name, doing) => Effect.suspend(() => Effect.as(say(`${doing} ${name}`), part(name, doing))),
      expect: () => Effect.void,
      note: say,
      warn: (text) => say(`warning: ${text}`),
      error: say,
      inherit: (what, body) => Effect.andThen(say(what), body),
      done: (summary) => Effect.suspend(() => {
        end();

        return say(`done${summary ? `: ${summary}` : ""}${took(start)}`);
      }),
      fail: (reason) => Effect.suspend(() => {
        end();
        const shown = tail.splice(0);

        return Effect.andThen(Effect.forEach(shown, line => say(`| ${line}`), { discard: true }), say(`FAILED${reason ? `: ${reason}` : ""}${took(start)}`));
      }),
    };

    this.active = stage;

    return stage;
  }

  ask<Q extends Question>(question: Q): Effect.Effect<Answer<Q>> {
    return Effect.die(new Error(`no prompt opens without a terminal: ${question.message}`));
  }

  note(text: string) {
    return Effect.forEach(text.split("\n"), line => this.write(`${this.command}: ${line}`), { discard: true });
  }

  finish(steps: Array<NextStep>) {
    return Effect.suspend(() => Effect.andThen(
      this.write(`${this.command}: done (${elapsed(performance.now() - this.started) || "0s"})`),
      Effect.forEach(steps.flatMap(step => step.items), item => this.write(`next: ${[item.label.replace(/:$/, ""), item.value].filter(Boolean).join(": ")}`), { discard: true }),
    ));
  }

  stopped(reason: string) {
    const [first, ...rest] = reason.split("\n");

    return Effect.andThen(this.writeError(`${this.command}: stopped: ${first}`), Effect.forEach(rest, line => this.writeError(`${this.command}: ${line}`), { discard: true }));
  }

  interrupted() {
    return this.writeError(`${this.command}: interrupted; run ${this.command} again to continue`);
  }
}
