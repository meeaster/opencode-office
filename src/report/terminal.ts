// The terminal renderer: permanent lines in the guide's style (a bar down the left, a symbol per
// message), live rows for the running stage, and effect/cli's Prompt for questions. Everything is
// written through Effect's Terminal, one operation at a time, so a spinner frame or a batched log
// frame never lands in the middle of another write.
import { styleText } from "node:util";

import { Effect, Fiber, Match, Option, Semaphore, Terminal } from "effect";
import type { Context, FileSystem, Path, Scope } from "effect";

import { term } from "../lib/env.ts";
import { elapsed, partFailure } from "./reporter.ts";
import type { Answer, NextStep, Part, Question, Reporter, Stage } from "./reporter.ts";

/** Lines of output the live log shows while it runs. */
const logLimit = 3;

/** A stage that finishes within this is printed as one line, with no spinner flashing first. */
const quiet = 150;

const dim = (text: string) => styleText("dim", text);
const gray = (text: string) => styleText("gray", text);
const graphemes = new Intl.Segmenter();

/** The guide's symbols, in ASCII on the Linux console, which has no box drawing. */
function symbols(unicode: boolean) {
  const or = (glyph: string, ascii: string) => (unicode ? glyph : ascii);

  return {
    bar: or("│", "|"), start: or("┌", "T"), end: or("└", "—"), step: or("◇", "o"), info: or("●", "•"), success: or("◆", "*"), warn: or("▲", "!"), error: or("■", "x"),
    horizontal: or("─", "-"), topRight: or("╮", "+"), connect: or("├", "+"), bottomRight: or("╯", "+"),
  };
}

type Symbols = ReturnType<typeof symbols>;

/** One line cut to fit `columns`: wrapped live rows break their erasing. */
function fit(columns: number, line: string, reserve = 4): string {
  const width = Math.max(1, columns - reserve);

  const text = line.replaceAll("\t", "    ");

  if (Bun.stringWidth(text) <= width) {
    return text;
  }

  let used = 0;
  let end = 0;

  for (const { segment, index } of graphemes.segment(text)) {
    used += Bun.stringWidth(segment);

    if (used >= width) {
      break;
    }
    end = index + segment.length;
  }

  return `${text.slice(0, end)}…`;
}

/** A message wrapped at words to the guide's width, so a long one doesn't break the bar down the left. */
function wrap(columns: number, text: string): string {
  const width = Math.max(30, columns - 4);

  return text
    .split("\n")
    .map((paragraph) => {
      const lines: Array<string> = [];
      let line = "";

      for (const word of paragraph.split(" ")) {
        if (line !== "" && line.length + 1 + word.length > width) {
          lines.push(line);
          line = word;
        } else {
          line = line === "" ? word : `${line} ${word}`;
        }
      }

      return [...lines, line].join("\n");
    })
    .join("\n");
}

// An SGR sequence, then one grapheme of anything else.
/** Whether `value` answers `question`: a boolean for confirm, text for select and text. */
function answers<Q extends Question>(question: Q, value: boolean | string): value is Answer<Q> {
  return question.kind === "confirm" ? typeof value === "boolean" : typeof value === "string";
}

const styled = /\u001b\[[0-9;]*m/y;

/**
 * Wraps lines wider than `width` columns at the last space, or anywhere in a word longer than a
 * line, closing an open style before each break and reopening it after.
 */
function wrapStyled(text: string, width: number): string {
  return text.split("\n").map((line) => {
    if (Bun.stringWidth(line) <= width) {
      return line;
    }

    const open: Array<string> = [];
    const done: Array<string> = [];
    let out = "";
    let used = 0;
    // Where the last space in `out` is, and the width written after it.
    let space = -1;
    let afterSpace = 0;
    let index = 0;

    const reopen = () => `${open.length > 0 ? "\u001b[0m" : ""}\n${open.join("")}`;

    while (index < line.length) {
      styled.lastIndex = index;
      const code = styled.exec(line);

      if (code !== null) {
        out += code[0];
        index += code[0].length;

        if (code[0] === "\u001b[0m" || /\[(22|39|49)m$/.test(code[0])) {
          open.length = 0;
        } else {
          open.push(code[0]);
        }
        continue;
      }

      const [{ segment }] = graphemes.segment(line.slice(index, index + 8));
      const cells = Bun.stringWidth(segment);

      if (used + cells > width) {
        if (space >= 0) {
          done.push(out.slice(0, space) + reopen());
          out = out.slice(space + 1);
          used = afterSpace;
        } else {
          done.push(out + reopen());
          out = "";
          used = 0;
        }

        space = -1;
        afterSpace = 0;
      }

      if (segment === " ") {
        space = out.length;
        afterSpace = 0;
      } else {
        afterSpace += cells;
      }

      out += segment;
      used += cells;
      index += segment.length;
    }

    return done.join("") + out;
  }).join("\n");
}

/** What the reporter and its stages write through: the terminal, one operation at a time. */
class Screen {
  columns = 80;

  constructor(
    private readonly terminal: Terminal.Terminal,
    private readonly lock: Semaphore.Semaphore,
    private readonly scope: Scope.Scope,
    readonly symbols: Symbols,
  ) {}

  write(text: string): Effect.Effect<void> {
    return Effect.orDie(this.terminal.display(text));
  }

  /** Runs `effect` alone among the renderer's writes, with the terminal's width read first. */
  locked<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return this.lock.withPermits(1)(Effect.andThen(Effect.map(this.terminal.columns, (columns) => {
      this.columns = columns || 80;
    }), effect));
  }

  /** Runs `effect` after `millis`, under the lock, in the reporter's scope. */
  later(millis: number, effect: Effect.Effect<void>): Effect.Effect<Fiber.Fiber<void>> {
    return Effect.forkIn(Effect.andThen(Effect.sleep(millis), this.locked(effect)), this.scope);
  }

  /** Runs `effect` every `millis` under the lock until interrupted. */
  every(millis: number, effect: Effect.Effect<void>): Effect.Effect<Fiber.Fiber<never>> {
    return Effect.forkIn(Effect.forever(Effect.andThen(Effect.sleep(millis), this.locked(effect))), this.scope);
  }

  /** A permanent message: the bar, then `symbol` before its first line and the bar before the rest. */
  log(text: string, symbol: string): Effect.Effect<void> {
    const bar = gray(this.symbols.bar);
    const [first = "", ...rest] = text.split("\n");
    const lines = [bar, first.length > 0 ? `${symbol}  ${first}` : symbol, ...rest.map((line) => (line.length > 0 ? `${bar}  ${line}` : bar))];

    return this.write(`${lines.join("\n")}\n`);
  }

  info(text: string) {
    return this.log(text, styleText("blue", this.symbols.info));
  }

  success(text: string) {
    return this.log(text, styleText("green", this.symbols.success));
  }

  step(text: string) {
    return this.log(text, styleText("green", this.symbols.step));
  }

  warning(text: string) {
    return this.log(text, styleText("yellow", this.symbols.warn));
  }

  error(text: string) {
    return this.log(text, styleText("red", this.symbols.error));
  }

  message(text: string) {
    return this.log(text, gray(this.symbols.bar));
  }

  cancel(text: string) {
    return this.write(`${gray(this.symbols.end)}  ${styleText("red", text)}\n\n`);
  }

  /** A titled box of lines, wrapped to fit inside the guide. */
  note(text: string, title: string) {
    const { bar, horizontal, topRight, connect, bottomRight, step } = this.symbols;
    const lines = ["", ...wrapStyled(text, this.columns - 6).split("\n"), ""];
    const inner = Math.max(...lines.map((line) => Bun.stringWidth(line)), Bun.stringWidth(title)) + 2;
    const rows = lines.map((line) => `${gray(bar)}  ${line}${" ".repeat(inner - Bun.stringWidth(line))}${gray(bar)}`).join("\n");

    return this.write(`${gray(bar)}\n${styleText("green", step)}  ${styleText("reset", title)} ${gray(horizontal.repeat(Math.max(inner - Bun.stringWidth(title) - 1, 1)) + topRight)}\n${rows}\n${gray(connect + horizontal.repeat(inner + 2) + bottomRight)}\n`);
  }
}

type PromptServices = FileSystem.FileSystem | Path.Path | Terminal.Terminal;

/**
 * The reporter for a terminal. Its spinners and log frames run as fibers in the scope it is made
 * in, which ends with the command's report.
 */
export const terminalReporter = Effect.fnUntraced(function* (command: string, rerun: string) {
  const terminal = yield* Terminal.Terminal;
  const services = yield* Effect.context<PromptServices>();
  const screen = new Screen(terminal, yield* Semaphore.make(1), yield* Effect.scope, symbols((yield* term) !== "linux"));
  const reporter = new TerminalReporter(screen, command, rerun, services);

  // A command that ends without ending its stage leaves no spinner running or cursor hidden.
  yield* Effect.addFinalizer(() => screen.locked(reporter.active?.abandon() ?? Effect.void));

  return reporter;
});

class TerminalReporter implements Reporter {
  readonly interactive = true;
  active: TerminalStage | undefined;

  /** `rerun` says how to continue, such as "Run office setup again to continue". */
  constructor(
    private readonly screen: Screen,
    private readonly command: string,
    private readonly rerun: string,
    private readonly services: Context.Context<PromptServices>,
  ) {}

  begin(context: string) {
    const { screen } = this;

    // The intro doesn't wrap: the context is cut to the line.
    return screen.locked(Effect.suspend(() => screen.write(`${gray(screen.symbols.start)}  ${styleText(["bgCyan", "black"], ` ${this.command} `)} ${dim(fit(screen.columns, context, this.command.length + 8))}\n`)));
  }

  stage(name: string) {
    return this.screen.locked(Effect.gen({ self: this }, function* () {
      const stage: TerminalStage = new TerminalStage(this.screen, name, () => {
        if (this.active === stage) {
          this.active = undefined;
        }
      });

      this.active = stage;
      yield* stage.start();

      return stage;
    }));
  }

  ask<Q extends Question>(question: Q): Effect.Effect<Answer<Q>> {
    const { screen } = this;

    return Effect.gen({ self: this }, function* () {
      const resume = yield* screen.locked(this.active?.pause() ?? Effect.succeed(undefined));
      // Loaded with the first question, so a run that asks none doesn't load the prompts.
      const { Prompt } = yield* Effect.promise(() => import("effect/cli"));
      const message = wrap(screen.columns, question.message);

      const prompt = Match.value<Question>(question).pipe(Match.discriminatorsExhaustive("kind")({
        confirm: ({ initial }) => Prompt.Confirm({ message, initial: initial ?? true }),
        select: ({ options }) => Prompt.Select({ message, choices: options.map(option => ({ title: option.label, value: option.value, description: option.hint })) }),
        text: ({ validate }) => Prompt.String({
          message,
          validate: value => {
            const problem = validate?.(value);

            return problem === undefined ? Effect.succeed(value) : Effect.fail(problem);
          },
        }),
      }));

      // Esc, Ctrl+C and Ctrl+D quit a prompt.
      const answer = yield* prompt.pipe(Effect.map(Option.some<boolean | string>), Effect.catchTag("QuitError", () => Effect.succeedNone), Effect.provide(this.services));

      if (Option.isNone(answer)) {
        yield* screen.locked(Effect.andThen(this.active?.abandon() ?? Effect.void, screen.cancel(`Stopped at your request. ${this.rerun}.`)));

        return yield* Effect.interrupt;
      }

      if (resume !== undefined) {
        yield* screen.locked(resume);
      }

      if (!answers(question, answer.value)) {
        return yield* Effect.die(new Error(`a ${question.kind} prompt answered ${typeof answer.value}`));
      }

      return answer.value;
    });
  }

  note(text: string) {
    return this.screen.locked(Effect.suspend(() => this.screen.info(wrap(this.screen.columns, text))));
  }

  finish(steps: Array<NextStep>) {
    const { screen } = this;

    return screen.locked(Effect.gen({ self: this }, function* () {
      const columns = screen.columns;

      for (const step of steps) {
        const width = Math.max(0, ...step.items.filter((item) => item.value && item.label).map((item) => item.label.length));
        // Side by side when it fits; otherwise each value under its label.
        const fits = step.items.every((item) => !item.value || width + 2 + item.value.length <= columns - 8);

        const line = (item: (typeof step.items)[number]) => {
          if (!item.value) {
            return wrap(columns, item.label);
          }

          if (item.label === "") {
            return `  ${styleText("cyan", item.value)}`;
          }

          return fits ? `${item.label.padEnd(width)}  ${styleText("cyan", item.value)}` : `${wrap(columns, item.label)}\n  ${styleText("cyan", item.value)}`;
        };

        yield* screen.note(step.items.map(line).join("\n"), step.title);
      }

      yield* screen.write(`${gray(screen.symbols.bar)}\n${gray(screen.symbols.end)}  ${this.command} is done.\n\n`);
    }));
  }

  stopped(reason: string) {
    const { screen } = this;

    return screen.locked(Effect.gen({ self: this }, function* () {
      yield* this.active?.abandon() ?? Effect.void;
      // The closing line doesn't indent a second line, so the reason goes in a message above it.
      yield* screen.error(wrap(screen.columns, reason));
      yield* screen.cancel(`Stopped. Once that's fixed, ${this.rerun.charAt(0).toLowerCase()}${this.rerun.slice(1)}.`);
    }));
  }

  interrupted() {
    const { screen } = this;

    return screen.locked(Effect.gen({ self: this }, function* () {
      yield* this.active?.abandon() ?? Effect.void;
      yield* screen.write("\r"); // over the terminal's ^C echo
      yield* screen.cancel(`Interrupted. ${this.rerun}.`);
    }));
  }
}

/** Animation frames overwrite only the leading glyph, never erase and repaint a stationary label. */
class StatusLine {
  private drawn = "";
  private readonly started = performance.now();
  private frame = 0;
  private seconds = 0;
  private ticker: Fiber.Fiber<never> | undefined;

  constructor(private readonly screen: Screen, private text: string) {}

  start() {
    return Effect.gen({ self: this }, function* () {
      yield* this.screen.write("\u001B[?25l");
      yield* this.draw();
      this.ticker = yield* this.screen.every(100, this.tick());
    });
  }

  private tick() {
    return Effect.suspend(() => {
      this.frame++;
      const seconds = Math.floor((performance.now() - this.started) / 1000);

      const previous = this.seconds;
      this.seconds = seconds;

      if (this.drawn !== this.text) {
        return this.draw();
      }

      return this.screen.write(`\r${this.glyph()}${seconds === previous ? "" : this.clock(seconds)}`);
    });
  }

  private glyph(): string {
    return styleText("magenta", ["◒", "◐", "◓", "◑"][this.frame % 4]);
  }

  private clock(seconds: number): string {
    return ` ${`${seconds}s`.padStart(6)} `;
  }

  private draw() {
    return Effect.suspend(() => {
      this.drawn = this.text;

      return this.screen.write(`\r${this.glyph()}${this.clock(this.seconds)} ${this.text}\u001B[K`);
    });
  }

  message(text: string): void {
    this.text = text;
  }

  above(line: string) {
    return Effect.andThen(this.screen.write(`\r${line.replaceAll("\n", "\u001B[K\n")}\u001B[K\n`), this.draw());
  }

  clear() {
    return Effect.andThen(this.ticker === undefined ? Effect.void : Fiber.interrupt(this.ticker), this.screen.write("\r\u001B[K\u001B[?25h"));
  }
}

/** Cursor rests just below the visible rows. The heading above them is never part of a repaint. */
class LiveLog {
  private readonly lines: Array<string> = [];
  private rows = 0;
  private timer: Fiber.Fiber<void> | undefined;

  constructor(private readonly screen: Screen) {}

  heading(text: string) {
    return Effect.suspend(() => this.screen.step(fit(this.screen.columns, text)));
  }

  message(line: string) {
    return Effect.gen({ self: this }, function* () {
      this.lines.push(line);

      if (this.lines.length > logLimit) {
        this.lines.shift();
      }
      this.timer ??= yield* this.screen.later(100, this.paint());
    });
  }

  private paint() {
    return Effect.suspend(() => {
      this.timer = undefined;
      const up = this.rows ? `\u001B[${this.rows}A` : "";
      const frame = up + this.lines.map((entry) => `\r  ${fit(this.screen.columns, entry)}\u001B[K\n`).join("");

      this.rows = this.lines.length;

      return this.screen.write(frame);
    });
  }

  clear() {
    return Effect.andThen(this.timer === undefined ? Effect.void : Fiber.interrupt(this.timer), Effect.suspend(() => (this.rows ? this.screen.write(`\u001B[${this.rows}A\r\u001B[J`) : Effect.void)));
  }
}

/** Each method runs under the screen's lock, except where it hands the terminal to a body. */
class TerminalStage implements Stage {
  private readonly started = performance.now();
  private paused = 0;
  private spin: StatusLine | undefined;
  private log: LiveLog | undefined;
  private detailText: string | undefined;
  private lazy: Fiber.Fiber<void> | undefined;
  private message: string;
  /** Notes, warnings and errors, shown when the stage ends or something pauses it. */
  private readonly pending: Array<{ kind: "note" | "warn" | "error"; text: string }> = [];
  private readonly tail: Array<string> = [];
  private readonly running: Array<string> = [];
  private total = 0;
  private finishedParts = 0;
  private readonly completedLines: Array<string> = [];
  /** Output of parts that failed, shown on their own when the stage fails. */
  private readonly failedParts: Array<string> = [];
  /** Whether the stage's header line has been written above its part lines. */
  private headed = false;
  private finished = false;

  constructor(private readonly screen: Screen, private readonly name: string, private readonly onEnd: () => void) {
    this.message = name;
  }

  /** Waits to show the live view until the stage has run long enough to need one. */
  start() {
    return Effect.gen({ self: this }, function* () {
      this.lazy = yield* this.screen.later(quiet, this.show());
    });
  }

  private stopLazy() {
    const lazy = this.lazy;

    this.lazy = undefined;

    return lazy === undefined ? Effect.void : Fiber.interrupt(lazy);
  }

  private show() {
    return Effect.gen({ self: this }, function* () {
      this.lazy = undefined;

      if (this.finished || this.spin !== undefined || this.log !== undefined) {
        return;
      }

      this.spin = new StatusLine(this.screen, this.spinnerText());
      yield* this.spin.start();
    });
  }

  /**
   * The spinner's message, kept to one line: writing above a spinner relies on it erasing exactly
   * one. While parts run, the stage's header is above them, so the spinner carries only the count
   * and the names in flight.
   */
  private spinnerText(): string {
    const columns = this.screen.columns;

    if (this.running.length === 0) {
      return fit(columns, this.message, 12);
    }

    const verbs = new Set(this.running.map((entry) => entry.split(" ")[0]));
    const names = verbs.size === 1 ? `${[...verbs][0]} ${this.running.map((entry) => entry.slice(entry.indexOf(" ") + 1)).join(", ")}` : this.running.join(", ");
    const count = this.total > 0 ? `${this.finishedParts}/${this.total} done · ` : "";

    return fit(columns, `${count}${names}`, 12);
  }

  private refresh(): void {
    this.spin?.message(this.spinnerText());
  }

  private clearSpin() {
    const spin = this.spin;

    this.spin = undefined;

    return spin?.clear() ?? Effect.void;
  }

  private clearLog() {
    const log = this.log;

    this.log = undefined;

    return log?.clear() ?? Effect.void;
  }

  /** Switch from quiet progress to the current step's subprocess output. */
  private logView() {
    return Effect.gen({ self: this }, function* () {
      if (this.log !== undefined) {
        return this.log;
      }
      yield* this.stopLazy();
      yield* this.clearSpin();
      const log = new LiveLog(this.screen);

      this.log = log;
      yield* log.heading(this.message);

      return log;
    });
  }

  /** Writes a persistent line above the live spinner, which redraws itself below it. */
  private above(line: string) {
    return Effect.gen({ self: this }, function* () {
      yield* this.clearLog();

      if (this.spin) {
        yield* this.spin.above(line);
      } else {
        yield* this.screen.write(`${line}\n`);
      }
    });
  }

  /** The stage's name above its part lines, once. */
  private header() {
    return Effect.suspend(() => {
      if (this.headed) {
        return Effect.void;
      }
      this.headed = true;

      return this.above(`${gray(this.screen.symbols.bar)}\n${styleText("green", this.screen.symbols.step)}  ${this.name}`);
    });
  }

  private took(): string {
    return elapsed(performance.now() - this.started - this.paused);
  }

  private flush() {
    return Effect.gen({ self: this }, function* () {
      if (this.completedLines.length > 0) {
        yield* this.screen.write(`${this.completedLines.splice(0).join("\n")}\n`);
      }

      for (const { kind, text } of this.pending.splice(0)) {
        const wrapped = wrap(this.screen.columns, text);

        if (kind === "note") {
          yield* this.screen.info(wrapped);
        } else if (kind === "warn") {
          yield* this.screen.warning(wrapped);
        } else {
          yield* this.screen.error(wrapped);
        }
      }
    });
  }

  /** Clears the live view for a prompt or the terminal's own use; the returned Effect brings it back. Unlocked: the caller holds the lock. */
  pause() {
    return Effect.gen({ self: this }, function* () {
      const at = performance.now();

      yield* this.stopLazy();
      yield* this.clearSpin();
      yield* this.clearLog();
      yield* this.flush();

      // @effect-diagnostics-next-line returnEffectInGen:off -- succeeds with the resume, which the caller runs later
      return Effect.gen({ self: this }, function* () {
        this.paused += performance.now() - at;

        if (!this.finished) {
          yield* this.start();
        }
      });
    });
  }

  /** Stops the live view without a result line. Unlocked: the caller holds the lock. */
  abandon() {
    return Effect.gen({ self: this }, function* () {
      this.finished = true;
      yield* this.stopLazy();
      yield* this.clearSpin();
      yield* this.clearLog();
      this.onEnd();
    });
  }

  private locked(effect: () => Effect.Effect<void>) {
    return this.screen.locked(Effect.suspend(effect));
  }

  detail(text: string) {
    return this.locked(() => Effect.gen({ self: this }, function* () {
      if (text === this.detailText) {
        return;
      }
      this.message = `${this.name}: ${text}`;

      if (this.log !== undefined) {
        yield* this.clearLog();
        yield* this.start();
      } else {
        this.refresh();
      }

      this.detailText = text;
    }));
  }

  output(line: string) {
    return this.locked(() => Effect.gen({ self: this }, function* () {
      this.tail.push(line);

      if (this.tail.length > 20) {
        this.tail.shift();
      }

      if (!this.finished) {
        yield* (yield* this.logView()).message(line);
      }
    }));
  }

  expect(parts: number) {
    return this.locked(() => Effect.sync(() => {
      this.total = parts;
      this.refresh();
    }));
  }

  part(name: string, doing: string): Effect.Effect<Part> {
    const entry = `${doing} ${name}`;
    const own: Array<string> = [];
    let partStarted = 0;

    const end = () => {
      this.running.splice(this.running.indexOf(entry), 1);
      this.finishedParts++;
      this.refresh();
    };

    const part: Part = {
      output: (line) => Effect.sync(() => {
        own.push(line);

        if (own.length > 10) {
          own.shift();
        }
      }),
      done: (summary) => this.locked(() => Effect.sync(() => {
        end();
        const rest = [summary ?? "done", elapsed(performance.now() - partStarted)].filter(Boolean).join(" · ");

        this.completedLines.push(`${gray(this.screen.symbols.bar)}  ${styleText("green", "✓")} ${name}  ${dim(rest)}`);
      })),
      fail: (why) => this.locked(() => {
        const { reason, evidence } = partFailure(why, own);

        end();
        this.failedParts.push(`${entry}: ${reason}`, ...evidence);

        return this.above(`${gray(this.screen.symbols.bar)}  ${styleText("red", "✗")} ${name}  ${styleText("red", fit(this.screen.columns, reason, name.length + 10))}`);
      }),
    };

    return this.locked(() => Effect.gen({ self: this }, function* () {
      partStarted = performance.now();
      yield* this.header();
      this.running.push(entry);
      this.refresh();
    })).pipe(Effect.as(part));
  }

  note(text: string) {
    return this.locked(() => Effect.sync(() => this.pending.push({ kind: "note", text })));
  }

  warn(text: string) {
    return this.locked(() => Effect.sync(() => this.pending.push({ kind: "warn", text })));
  }

  error(text: string) {
    return this.locked(() => Effect.sync(() => this.pending.push({ kind: "error", text })));
  }

  inherit<A, E, R>(what: string, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.acquireUseRelease(
      this.screen.locked(Effect.gen({ self: this }, function* () {
        const resume = yield* this.pause();

        yield* this.screen.step(wrap(this.screen.columns, what));

        // @effect-diagnostics-next-line returnEffectInGen:off -- succeeds with the resume, which the release runs
        return resume;
      })),
      () => body,
      (resume) => this.screen.locked(resume),
    );
  }

  private end() {
    this.finished = true;
    this.onEnd();

    return this.stopLazy();
  }

  done(summary?: string) {
    return this.locked(() => Effect.gen({ self: this }, function* () {
      yield* this.end();

      const rest = [summary, this.took()].filter(Boolean).join(" · ");

      yield* this.clearLog();
      yield* this.clearSpin();
      const [first = "", ...more] = wrap(this.screen.columns, `${this.name}  ${rest}`).split("\n");

      yield* this.screen.success([first.startsWith(`${this.name}  `) ? `${this.name}  ${dim(first.slice(this.name.length + 2))}` : first, ...more.map(dim)].join("\n"));
      yield* this.flush();
    }));
  }

  fail(reason?: string) {
    return this.locked(() => Effect.gen({ self: this }, function* () {
      yield* this.end();

      // Without a reason of its own, the step it was on says where it failed.
      const why = reason ?? (this.detailText === undefined ? undefined : `while ${this.detailText}`);
      const line = `${this.name} failed${this.took() ? ` after ${this.took()}` : ""}${why ? `: ${why}` : ""}`;
      // Only the output that explains the failure stays: a failed part's, else the stage's last lines.
      const evidence = this.failedParts.length > 0 ? this.failedParts : this.tail.slice(-12);

      yield* this.clearLog();
      yield* this.clearSpin();
      yield* this.screen.error(wrap(this.screen.columns, line));

      if (evidence.length > 0) {
        yield* this.screen.message(evidence.map((entry) => dim(fit(this.screen.columns, entry, 6))).join("\n"));
      }

      yield* this.flush();
    }));
  }
}
