const token =
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza|glpat-|npm_|hf_|sk_live_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/;
export function tokenLike(value: string) {
  return token.test(value);
}
function opaque(value: string) {
  return value.length >= 20 && /\d/.test(value) && /[a-z]/i.test(value);
}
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
    .replaceAll(/(\bauthorization[ \t]*:[ \t]*)Bearer[ \t]+[\w.~+/=-]+/gi, "$1" + hidden)
    .replaceAll(/\bBearer\s+([\w.+/=-]+)/gi, (match, value: string) =>
      opaque(value) ? hidden : match,
    )
    .replaceAll(/\bBasic\s+([A-Za-z0-9+/]+=*)/gi, (match, value: string) =>
      Buffer.from(value, "base64").includes(58) ? hidden : match,
    )
    .replaceAll(
      /([?&](?:X-Amz-Signature|X-Goog-Signature|Signature|sig)=)([^&#\s"']+)/gi,
      (match, key: string, value: string) =>
        value.length >= 20 || /^.[xX]-/.test(key) ? key + hidden : match,
    )
    .replaceAll(/(https?:\/\/)([^/?#\s@"']+)@/gi, (match, scheme: string, user: string) =>
      user.includes(":") || opaque(user) ? scheme + hidden + "@" : match,
    )
    .replaceAll(new RegExp(token, "g"), hidden);
}
export function diagnosticText(value: string, known: Iterable<string> = []) {
  return filterText(value, known)
    .replaceAll(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, hidden)
    .replaceAll(/(\b(?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, "$1" + hidden)
    .replaceAll(
      /((?:authorization|cookie|api[_-]?key|password|passwd|secret|token|["'](?:access|refresh)["'])["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,}]+)/gi,
      // A quoted CLI command names how to fetch a credential. Its output
      // is still sensitive, and filterText has already removed known values.
      (match, key: string, at: number, input: string) =>
        /^token:\s+$/i.test(key) && input.startsWith("gh auth token`", at + key.length)
          ? match
          : key + hidden,
    );
}
export function filteredJson(value: unknown, known: Iterable<string> = [], space?: number) {
  return JSON.stringify(
    value,
    (key, item: unknown) =>
      typeof item === "string" &&
      /^(source|note|body|description|why|prompt|reason|text|output|message|title|decision|detail|whatsDifferent|reasons)$/.test(
        key,
      )
        ? filterText(item, known)
        : item,
    space,
  );
}
