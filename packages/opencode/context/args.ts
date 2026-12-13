// `office opencode context` arguments: a fresh estimate for a folder, or a read of one existing session.
import { Result } from "effect";

export type ModelRef = { readonly providerID: string; readonly id: string; readonly variant?: string };

export type Show = "system" | "tools" | "first-turn";

export type View = { readonly package?: string; readonly verbose: boolean; readonly json: boolean; readonly show?: Show };

export type Request =
  | ({ readonly kind: "fresh"; readonly directory?: string; readonly model?: ModelRef } & View)
  | ({ readonly kind: "existing"; readonly sessionID: string } & View);

export const usage = "[--dir <folder>] [--model <provider/model[#variant]>] | --session <id>; [--package <id>] [--verbose] [--json] [--show system|tools|first-turn]";

const valued = new Set(["--dir", "--model", "--package", "--session", "--show"]);

const switches = new Set(["--verbose", "--json"]);

const isShow = (value: string): value is Show => value === "system" || value === "tools" || value === "first-turn";

/** `provider/model#variant`, as OpenCode writes a model. */
export function parseModel(text: string): ModelRef | undefined {
  const match = /^([^/#\s]+)\/([^#\s]+)(?:#([^#\s]+))?$/.exec(text);

  if (match === null) {
    return undefined;
  }

  return { providerID: match[1], id: match[2], variant: match[3] } satisfies ModelRef;
}

export const formatModel = (model: ModelRef) => `${model.providerID}/${model.id}${model.variant === undefined || model.variant === "default" ? "" : `#${model.variant}`}`;

/** Parses every argument before anything reaches OpenCode; fails with the one-line reason. */
export function parseArgs(args: ReadonlyArray<string>): Result.Result<Request, string> {
  const given = new Map<string, string>();
  const on = new Set<string>();

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals === -1 ? arg : arg.slice(0, equals);

    if (switches.has(flag) && equals === -1) {
      if (on.has(flag)) {
        return Result.fail(`${flag} is given twice`);
      }
      on.add(flag);
      continue;
    }

    if (!valued.has(flag)) {
      return Result.fail(`unknown argument ${JSON.stringify(arg)}`);
    }

    if (given.has(flag)) {
      return Result.fail(`${flag} is given twice`);
    }
    const value = equals === -1 ? args[++index] : arg.slice(equals + 1);

    if (value === undefined || value === "" || (equals === -1 && value.startsWith("--"))) {
      return Result.fail(`${flag} needs a value`);
    }
    given.set(flag, value);
  }
  const pkg = given.get("--package");

  if (pkg !== undefined && !/^[a-z0-9][a-z0-9._-]*$/i.test(pkg)) {
    return Result.fail(`--package ${JSON.stringify(pkg)} is not a package ID such as executor`);
  }
  const show = given.get("--show");

  if (show !== undefined && !isShow(show)) {
    return Result.fail(`--show ${JSON.stringify(show)} is not system, tools or first-turn`);
  }
  const view: View = { verbose: on.has("--verbose"), json: on.has("--json"), package: pkg, show };
  const sessionID = given.get("--session");

  if (sessionID !== undefined) {
    if (given.has("--dir") || given.has("--model")) {
      return Result.fail("--session reads the session's own folder and model; leave out --dir and --model");
    }

    if (!/^ses_[A-Za-z0-9]+$/.test(sessionID)) {
      return Result.fail(`--session ${JSON.stringify(sessionID)} is not a session ID such as ses_…`);
    }

    return Result.succeed({ kind: "existing", sessionID, ...view });
  }
  if (show === "first-turn") {
    return Result.fail("--show first-turn reads a session's stored first turn; pass --session <id>");
  }
  const modelText = given.get("--model");
  const model = modelText === undefined ? undefined : parseModel(modelText);

  if (modelText !== undefined && model === undefined) {
    return Result.fail(`--model ${JSON.stringify(modelText)} is not a model such as openai/gpt-6-luna#low`);
  }
  const directory = given.get("--dir");

  return Result.succeed({ kind: "fresh", directory, model, ...view });
}