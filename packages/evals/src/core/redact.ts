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
    .replaceAll(/\bBearer\s+[\w.+/=-]{20,}/gi, hidden)
    .replaceAll(
      /([?&](?:X-Amz-Signature|X-Goog-Signature|Signature|sig)=)[^&#\s"']+/gi,
      "$1" + hidden,
    )
    .replaceAll(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/gi, "$1" + hidden + "@")
    .replaceAll(
      /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g,
      hidden,
    );
}
export function diagnosticText(value: string, known: Iterable<string> = []) {
  return filterText(value, known)
    .replaceAll(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, hidden)
    .replaceAll(/(\b(?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, "$1" + hidden)
    .replaceAll(
      /((?:authorization|cookie|api[_-]?key|password|passwd|secret|token|["'](?:access|refresh)["'])["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,}]+)/gi,
      "$1" + hidden,
    );
}
export function filteredJson(value: unknown, known: Iterable<string> = [], space?: number) {
  return JSON.stringify(
    value,
    (_, item: unknown) => (typeof item === "string" ? filterText(item, known) : item),
    space,
  );
}
