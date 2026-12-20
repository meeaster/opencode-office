const hidden = "[redacted]";
export function filterText(value: string, known: Iterable<string> = []) {
  for (const secret of known) {
    value = value.replaceAll(secret, hidden);
  }
  return value
    .replaceAll(
      /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
      hidden,
    )
    .replaceAll(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, hidden)
    .replaceAll(/(\b(?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, "$1" + hidden)
    .replaceAll(
      /((?:authorization|cookie|api[_-]?key|password|passwd|secret|token|["'](?:access|refresh)["'])["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,}]+)/gi,
      "$1" + hidden,
    )
    .replaceAll(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, "$1" + hidden + "@")
    .replaceAll(
      /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
      hidden,
    );
}
export function filteredJson(value: unknown, known: Iterable<string> = [], space?: number) {
  return JSON.stringify(
    value,
    (key, item: unknown) => {
      if (typeof item !== "string") {
        return item;
      }
      if (
        /^(?:authorization|cookie|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|token)$/i.test(
          key,
        )
      ) {
        return hidden;
      }
      return filterText(item, known);
    },
    space,
  );
}
