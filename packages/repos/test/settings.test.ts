// How the repos package reads office.yaml's entries before anything checks them, as its access
// declaration does: in order, each problem naming the entry, its field and the rule.
import { expect, test } from "bun:test";
import { Result } from "effect";
import { readEntries } from "../settings.ts";

const problem = (entries: unknown) => {
  const read = readEntries({ entries });

  return Result.isFailure(read) ? read.failure : undefined;
};

test("entries are read in office.yaml's order; none is an empty list", () => {
  const entries = [{ name: "site", description: "The website", url: "https://example.invalid/site.git", ref: "main" }, { name: "notes", description: "Notes" }];

  expect(readEntries({ entries })).toEqual(Result.succeed(entries));
  expect(readEntries({})).toEqual(Result.succeed([]));
});

test("a wrong entry is named with its field and the rule, the first one only", () => {
  const good = { name: "good", description: "Fine" };

  expect(problem("x")).toBe("entries must be a list");
  expect(problem([good, "x"])).toBe("entries[1]: must be a mapping of name, description, url and ref");
  expect(problem([good, { name: "../escape", description: "Outside" }])).toBe("entries[1] (../escape): name must be one folder name under repos/, starting with a letter or digit, such as notes");
  expect(problem([{ description: "No name" }])).toBe("entries[0]: name must be one folder name under repos/, starting with a letter or digit, such as notes");
  expect(problem([{ name: "blank", description: "   " }])).toBe("entries[0] (blank): description must not be blank");
  expect(problem([{ name: "empty", description: "Empty URL", url: "" }])).toBe("entries[0] (empty): url must be a repository URL");
  expect(problem([{ name: "pinned", description: "No remote", ref: "main" }])).toBe("entries[0] (pinned): ref needs a url; a local-only checkout has no branch to clone");
  expect(problem([{ name: "extra", description: "More", branch: "main" }])).toBe("entries[0] (extra): branch is not a field; use name, description, url and ref");
  expect(problem([good, { name: "good", description: "Twice" }])).toBe("entries[1] (good): name is listed twice; each checkout needs its own folder under repos/");
});
