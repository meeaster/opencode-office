// Help's plain-text layout, without the parser, so a package command's help can use it too.

export function width(): number {
  return Math.min(100, process.stdout.isTTY ? process.stdout.columns || 100 : 100);
}

/** `text` in lines of at most `columns`, broken between words. */
export function wrap(text: string, columns: number): Array<string> {
  const lines: Array<string> = [];
  let line = "";

  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line !== "" && line.length + 1 + word.length > columns) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }

  return [...lines, line];
}

/** Two columns: each name, then its description wrapped beside it, or under it when the name is long. */
export function table(rows: ReadonlyArray<{ name: string; text: string }>, columns: number): Array<string> {
  const left = Math.min(32, Math.max(...rows.map(row => row.name.length)) + 2);

  return rows.flatMap(({ name, text }) => {
    const lines = wrap(text, Math.max(30, columns - left - 2));

    if (name.length + 2 > left) {
      return [`  ${name}`, ...lines.map(line => `  ${" ".repeat(left)}${line}`)];
    }

    return lines.map((line, index) => `  ${(index === 0 ? name : "").padEnd(left)}${line}`);
  });
}
