import { InputError } from "./parse.ts";

type Hunk = { oldStart: number; oldLines: number; newStart: number; lines: Array<string> };
export type PatchFile = {
  path: string;
  status: "added" | "deleted" | "modified";
  added: number;
  removed: number;
  binary: boolean;
  hunks: Array<Hunk>;
  text: string;
};

function unquote(name: string) {
  if (!name.startsWith('"')) {
    return name.replace(/\t$/, "");
  }
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
  const bytes = name
    .slice(1, name.lastIndexOf('"'))
    .replaceAll(/\\([0-7]{3})|\\(.)/g, (_, octal?: string, key?: string) =>
      octal ? String.fromCharCode(parseInt(octal, 8)) : (escapes[key ?? ""] ?? ""),
    );
  return Buffer.from(bytes, "latin1").toString("utf8");
}
// Without rename detection both names in the header are the same path.
function headerPath(line: string) {
  const names = line.slice("diff --git ".length);
  const first = names.startsWith('"')
    ? names.slice(0, names.indexOf('" ') + 1)
    : names.slice(0, (names.length - 1) / 2);
  return unquote(first).replace(/^a\//, "");
}

/** Read `git diff --no-renames` output. Hunk sizes, not markers, decide where content ends. */
export function parsePatch(patch: string): Array<PatchFile> {
  const lines = patch.split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const files: Array<PatchFile> = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith("diff --git ")) {
      throw new InputError("Expected a Git patch");
    }
    const start = i;
    const file: PatchFile = {
      path: headerPath(lines[i++]),
      status: "modified",
      added: 0,
      removed: 0,
      binary: false,
      hunks: [],
      text: "",
    };
    while (i < lines.length && !lines[i].startsWith("diff --git ")) {
      const line = lines[i++];
      if (line.startsWith("new file mode")) {
        file.status = "added";
      } else if (line.startsWith("deleted file mode")) {
        file.status = "deleted";
      } else if (line === "GIT binary patch" || line.startsWith("Binary files ")) {
        file.binary = true;
      }
      const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!range) {
        continue;
      }
      let before = Number(range[2] ?? 1),
        after = Number(range[4] ?? 1);
      const hunk: Hunk = {
        oldStart: Number(range[1]),
        oldLines: before,
        newStart: Number(range[3]),
        lines: [],
      };
      while (before > 0 || after > 0 || lines[i]?.startsWith("\\")) {
        const row = lines[i++];
        if (row === undefined) {
          throw new InputError("Truncated patch");
        }
        hunk.lines.push(row);
        if (row.startsWith("+")) {
          after--;
          file.added++;
        } else if (row.startsWith("-")) {
          before--;
          file.removed++;
        } else if (!row.startsWith("\\")) {
          before--;
          after--;
        }
        if (before < 0 || after < 0) {
          throw new InputError("Invalid patch hunk");
        }
      }
      file.hunks.push(hunk);
    }
    file.text = lines.slice(start, i).join("\n");
    files.push(file);
  }
  return files;
}

export type Mention = { path: string; line: number; text: string };
const checksPath = /(?:^|[^\w./-]|(?:\.\.\/){2,}\.\.)\/checks(?![\w-])|\bEVAL_/;
/**
 * Added lines that name the checks folder or a variable only checks have. Product code has no
 * reason to, and could use them to answer from the expected values while it is being checked.
 */
export function checkMentions(patch: string): Array<Mention> {
  const found = parsePatch(patch).flatMap((file) =>
    file.hunks.flatMap((hunk) => {
      let line = hunk.newStart - 1;
      return hunk.lines.flatMap((row) => {
        if (!/^[-\\]/.test(row)) {
          line++;
        }
        return row.startsWith("+") && checksPath.test(row.slice(1))
          ? [{ path: file.path, line, text: row.slice(1).trim().slice(0, 200) }]
          : [];
      });
    }),
  );
  return found.slice(0, 20);
}
export type Leak = {
  path: string;
  /** Line within the file's section of the patch. */
  line: number;
  text: string;
  /** Masked lines were replaced before judging. Mentions were left as written. */
  action: "masked" | "mention";
};

const vendors =
  "claude|anthropic|opus|sonnet|haiku|openai|chatgpt|codex|gpt-?\\d[\\w.-]*|gemini|deepseek|qwen|grok";
const attribution = [
  /\b(?:co-)?(?:authored|signed-off|reviewed|assisted|generated|written|created|built|implemented)[- ]?(?:by|with|using)\b\s*:?/i,
  /@author\b/i,
  /noreply@(?:anthropic|openai)\.com/i,
];
/** Words that would name either builder, beyond the vendors every builder might mention. */
export function builderNames(models: ReadonlyArray<string>) {
  return [
    ...new Set(
      models.flatMap((model) =>
        model
          .toLowerCase()
          .split("#")[0]
          .split(/[/\s_-]+/)
          .filter((word) => /^[a-z]{3,}$/.test(word) && !/^(?:agent|latest|mini|the)$/.test(word)),
      ),
    ),
  ];
}
export function identityWords(names: ReadonlyArray<string>) {
  const words = [vendors, ...names.map((n) => RegExp.escape(n))].join("|");
  return {
    any: new RegExp(`(?<![a-z0-9])(?:${words})(?![a-z])`, "i"),
    // A comment that speaks as, or is addressed from, a model.
    voice: new RegExp(
      `(?:\\bas (?:an? )?|\\bI(?:'m| am) |\\b(?:todo|note|fixme)\\s*\\(\\s*|(?://|#|\\*|<!--)\\s*\\[?)(?:${words}|AI (?:assistant|agent|model))\\]?\\s*(?:[:,)]|here\\b|[-\\u2013\\u2014]\\s)`,
      "i",
    ),
  };
}

/**
 * Replace comments that say who wrote the patch. A model name can also be ordinary
 * product code or a file name, so other mentions stay and are reported.
 */
export function maskIdentity(patch: string, names: ReadonlyArray<string>, orchestrated = false) {
  const roleCredit =
    /\b(?:(?:requested|suggested|reviewed|implemented|written|delegated|approved|assigned|authored|generated) by (?:the )?(?:orchestrator|builder subagent|subagent)|(?:the )?orchestrator (?:asked|requested|suggested|delegated))\b/i;
  let hold = false;
  const { any, voice } = identityWords(names);
  const leaks: Array<Leak> = [];
  const text = parsePatch(patch).map((file) => {
    let left = file.hunks.reduce((n, h) => n + h.lines.length, 0);
    const prose = /\.(?:md|mdx|txt|rst|adoc)$/i.test(file.path);
    if (file.status === "added" && any.test(file.path)) {
      leaks.push({ path: file.path, line: 1, text: file.path, action: "mention" });
    }
    const rows = file.text.split("\n");
    const first = rows.findIndex((r) => r.startsWith("@@ -"));
    return rows
      .map((row, i) => {
        if (file.binary || first < 0 || i <= first || left <= 0 || !row.startsWith("+")) {
          return row;
        }
        const named = any.test(row);
        const lead = (
          prose ? /^\+\s*(?:#+|<!--)?\s*/ : /^\+\s*(?:\/\/+|\/\*+|\*|#+|<!--|--|;+)\s*/
        ).exec(row)?.[0];
        const role = orchestrated && roleCredit.test(row);
        const signed =
          role ||
          voice.test(row) ||
          attribution.some(
            (p, k) => p.test(row) && (named || k > 0 || /<[^>\s]+@[^>]+>/.test(row)),
          );
        // Judges run this code, so only comments and prose can be rewritten safely.
        // A leading block comment can end before executable code on the same line.
        const mixed = role && /(?:\*\/|-->)\s*\S/.test(row);
        const masked = signed && lead !== undefined && !mixed;
        if (role && !masked) {
          hold = true;
        }
        if (signed || named) {
          leaks.push({
            path: file.path,
            line: i + 1,
            text: row.slice(1).trim().slice(0, 200),
            action: masked ? "masked" : "mention",
          });
        }
        if (!masked) {
          return row;
        }
        const close = /\s*(?:\*\/|-->)\s*$/.exec(row)?.[0] ?? "";
        return `${lead}[attribution removed]${close}`;
      })
      .join("\n");
  });
  return { text: text.length ? text.join("\n") + "\n" : "", leaks, hold };
}
