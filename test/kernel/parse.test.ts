import { expect, test } from "bun:test";

import { Result, Schema } from "effect";

import { decode, decodeOptions, issueLines, openDecodeOptions } from "../../src/parse.ts";
import { parsePackageLock, parseToolLock } from "../../src/lock-schema.ts";
import { mappingOf } from "../../src/schema.ts";

const Entry = Schema.Struct({ url: Schema.String.annotate({ message: "must be text" }), tags: Schema.optionalKey(Schema.Array(Schema.String)) });
const Document = Schema.Struct({ name: Schema.String, references: Schema.Array(Entry) });

test("decode gives the value, or every issue as `<field>: <message>`, a list position in brackets and the root as the file", () => {
  expect(decode(Document, { name: "t", references: [{ url: "u" }] })).toEqual({ ok: true, value: { name: "t", references: [{ url: "u" }] } });

  expect(decode(Document, { name: 3, references: [{ url: "u" }, { url: 4, tags: ["a", 5] }], extra: true })).toEqual({
    ok: false,
    errors: ["extra: Expected no excess property", "name: Expected string", "references[1].url: must be text", "references[1].tags[1]: Expected string"],
  });

  expect(decode(Document, { references: [{}] })).toEqual({ ok: false, errors: ["name: Missing key", "references[0].url: Missing key"] });
  expect(decode(Document, [])).toEqual({ ok: false, errors: ["the file: Expected object"] });
});

test("decoding another program's output drops the keys the schema doesn't declare", () => {
  expect(decode(Document, { name: "t", references: [{ url: "u", id: 1 }], extra: true }, openDecodeOptions)).toEqual({ ok: true, value: { name: "t", references: [{ url: "u" }] } });
});

test("a mapping's own message reads for the wrong type, an unknown key and a missing key", () => {
  const Mapping = mappingOf({ name: Schema.String, ref: Schema.optionalKey(Schema.String) }, "must be a mapping of name and ref");

  expect(decode(Mapping, "x")).toEqual({ ok: false, errors: ["the file: must be a mapping of name and ref"] });
  expect(decode(Mapping, { ref: "main", url: "u" })).toEqual({ ok: false, errors: ["url: must be a mapping of name and ref", "name: must be a mapping of name and ref"] });
});

test("issueLines places an issue decoded inside an Effect under where its value sits", () => {
  const result = Schema.decodeUnknownResult(Entry, decodeOptions)({ url: 1, tags: [2] });

  expect(Result.isFailure(result) && issueLines(result.failure.issue, ["packages", 0, "source"])).toEqual(["packages[0].source.url: must be text", "packages[0].source.tags[0]: Expected string"]);
});

test("office.lock's keyed sections keep any key as an entry, name a bad key, and place an entry's issues under section and key", () => {
  const commit = "0".repeat(40);

  expect(parsePackageLock({ constructor: { repo: "r", path: "p", ref: "v1", commit } })).toEqual({ ok: true, value: new Map([["constructor", { repo: "r", path: "p", ref: "v1", commit }]]) });
  expect(parsePackageLock({ notes: { repo: "r", path: "p", ref: "v1", commit: "abc" } })).toEqual({ ok: false, errors: ["packages.notes.commit: must be a full 40-character commit SHA"] });
  expect(parsePackageLock([])).toEqual({ ok: false, errors: ["packages: must be a mapping"] });
  expect(parseToolLock({ bun: { version: "1.2.3" }, "core:node": { version: "-1" } })).toEqual({ ok: false, errors: ["tools.bun: must be a backend-qualified tool, such as core:bun", "tools.core:node.version: must be an exact version"] });
});
