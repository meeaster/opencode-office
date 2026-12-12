import { Schema } from "effect";
import type { SettingValue } from "./index.ts";

const name = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/));
const text = Schema.String.check(Schema.isPattern(/\S/));
const git = Schema.Struct({
  name: Schema.optionalKey(text),
  email: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w+-]+(?:\.[\w+-]+)*@[\da-zA-Z]+(?:[.-][\da-zA-Z]+)*\.[a-zA-Z]{2,}$/u))),
  credentials: Schema.optionalKey(Schema.Literal("gh")),
}).check(Schema.makeFilter(value => (value.name === undefined) === (value.email === undefined), { message: "git needs both name and email, or neither" }));

export const Identity = Schema.Struct({
  name,
  state: Schema.optionalKey(text),
  git: Schema.optionalKey(git),
});

const id = name.check(Schema.makeFilter(value => !["machine", "config", "mise"].includes(value), { message: "reserved package id" }));
const file = text.check(Schema.makeFilter(value => value.startsWith("./") && !value.slice(2).split("/").some(part => !part || part === "." || part === "..") && !/[\\?#\0]/.test(value), { message: "expected a ./file inside the package" }));

export const Metadata = Schema.Struct({
  id,
  description: text,
  requires: Schema.optionalKey(Schema.Array(id).check(Schema.isUnique())),
  integrations: Schema.optionalKey(Schema.Record(id, file)),
  access: Schema.optionalKey(file),
});

export const strict = { onExcessProperty: "error", errors: "all" } as const;

/** Copy without silently dropping non-JSON fields, invoking getters or freezing caller-owned data. */
export function snapshot<T>(value: T, path: string): T;
export function snapshot(value: unknown, path: string): SettingValue {
  return copyJson(value, path, new Set());
}

function copyJson(value: unknown, path: string, parents: Set<object>): SettingValue {
  if (value === null || typeof value === "boolean" || typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  if (typeof value !== "object" || parents.has(value)) {
    throw new Error(`${path}: expected finite, acyclic JSON data`);
  }
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (!array && proto !== null && proto !== Object.prototype) {
    throw new Error(`${path}: expected a plain JSON object`);
  }

  parents.add(value);
  const copy: Record<string, SettingValue> | Array<SettingValue> = array ? [] : {};
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") {
      continue;
    }
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field) || (array && key !== String(copy.length))) {
      throw new Error(`${path}.${String(key)}: expected a JSON data property`);
    }
    Object.defineProperty(copy, key, { enumerable: true, value: copyJson(field.value, `${path}.${key}`, parents) });
  }
  if (array && copy.length !== value.length) {
    throw new Error(`${path}: expected a dense JSON array`);
  }
  parents.delete(value);
  Object.freeze(copy);
  return copy;
}

export function settings(value: unknown, path: string): Record<string, SettingValue> {
  const data = copyJson(value, path, new Set());
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${path}: expected a settings object`);
  }
  return data;
}
