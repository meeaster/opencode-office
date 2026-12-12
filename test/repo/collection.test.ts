import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect } from "effect";
import { Office, loadSelection } from "@office/core";
import type { Selection } from "@office/core";
import type { PackageError } from "@office/core/sdk";

type Factory = (...args: Array<unknown>) => Effect.Effect<unknown, PackageError, Selection>;

test("every official definition selects through its public subpath with resolvable metadata", async () => {
  const packages = dirname(fileURLToPath(import.meta.resolve("@office/core/standard")));
  const ids = new Set(Array.from(new Bun.Glob("*/office.ts").scanSync(packages), file => file.split("/")[0]));

  expect(ids.has("office")).toBe(true);
  for (const id of ids) {
    const exports: Record<string, Factory> = await import(`@office/core/${id}`);

    expect(Object.keys(exports), id).toHaveLength(1);
    const [select] = Object.values(exports);
    const { packages: selected } = await loadSelection(async () => ({
      default: Office.define({ name: "fixture" }, Effect.asVoid(id === "artifact-share" ? select({ url: "https://example.org" }) : select())),
    }));

    expect(selected.map(entry => entry.id)).toEqual([id]);
    const { moduleURL, metadata } = selected[0];

    expect(moduleURL).toBe(pathToFileURL(join(packages, id, "declaration.ts")).href);
    for (const provider of [...(metadata.requires ?? []), ...Object.keys(metadata.integrations ?? {})]) {
      expect(ids.has(provider), `${id} needs ${provider}`).toBe(true);
    }
    for (const file of [metadata.access, ...Object.values(metadata.integrations ?? {})]) {
      if (file) {
        expect(existsSync(new URL(file, moduleURL)), `${id}: ${file}`).toBe(true);
      }
    }
  }
});
