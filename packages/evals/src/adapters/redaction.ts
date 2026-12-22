import { filterText, diagnosticText, filteredJson } from "../core/redact.ts";

// Match opaque values from credentials already needed by this process, even
// when an error or a tool repeats one without a key or token prefix.
const known = new Set<string>();
export function protect(value: unknown) {
  if (typeof value === "string" && value.length > 0) {
    known.add(value);
    known.add(JSON.stringify(value).slice(1, -1));
    known.add(encodeURIComponent(value.toWellFormed()));
  }
}
export function protectCredentials(value: unknown) {
  if (!value || typeof value !== "object") {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (
      /(?:authorization|cookie|password|secret|token|key|access|refresh)$/i.test(key) &&
      (value !== process.env || (typeof item === "string" && item.length >= 8))
    ) {
      protect(item);
    }
    if (typeof item === "object") {
      protectCredentials(item);
    }
  }
}
protectCredentials(process.env);
export const leaks = (value: string) =>
  [...known].some((secret) => secret.length >= 12 && value.includes(secret));
export const evidence = (value: string) => filterText(value, known);
export const redact = (value: string) => diagnosticText(value, known);
export const safeJson = (value: unknown, space?: number) => filteredJson(value, known, space);
export function safeOutput(value: string) {
  if (/^\s*[[{]/.test(value)) {
    try {
      return (
        safeJson(JSON.parse(value), value.trim().includes("\n") ? 2 : undefined) +
        (value.endsWith("\n") ? "\n" : "")
      );
    } catch {
      /* Plain text beginning with a bracket. */
    }
  }
  return evidence(value);
}
