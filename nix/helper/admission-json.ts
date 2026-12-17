type Field = string | number | boolean | null | object

function field(value: unknown): Field {
  if (typeof value === "object" || typeof value === "string" || typeof value === "number" || typeof value === "boolean") { return value }
  throw new Error("invalid metadata value")
}

export function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) { throw new Error("expected an object") }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, field(item)]))
}

export function parse(text: string) { return object(JSON.parse(text)) }

export function string(value: unknown) {
  if (typeof value !== "string" || !value) { throw new Error("expected a nonempty string") }
  return value
}

export function list(value: unknown): Array<unknown> {
  if (!Array.isArray(value)) { throw new Error("expected an array") }
  return value
}
