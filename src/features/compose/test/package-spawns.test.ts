import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { parse } from "yaml";

import type { Office } from "../../../office.ts";
import { appliedSpawns, spawnsLabel } from "../services.ts";
import { preparePackageServices } from "../package-services.ts";
import { planSweep } from "../package-spawns.ts";
import type { Spawned } from "../package-spawns.ts";
import { Effect, Result } from "effect";
import { run } from "../../../../test/support/effect.ts";
import { parseManifest } from "../../../loader/sources/manifest-schema.ts";
import { recordRequiredBuiltins } from "../../../../test/support/test-builtin-record.ts";
import { definitionText, writePackage } from "../../../../test/support/test-package.ts";
import { readOffice } from "../../../../test/support/office.ts";

/** Prepares the office's package services and applies them, as `office up` does; the spawns labels it dropped. */
const applyServices = (office: Office, upgrade: boolean) => run(preparePackageServices(office, upgrade).pipe(Effect.flatMap(services => services.apply)));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-package-spawns-"));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes `path`; an office.yaml's office gets its required built-ins, as a synced office has. */
function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);

  if (basename(path) === "office.yaml") {
    recordRequiredBuiltins(dirname(path));
  }
}

const manifest = (name: string, head: string, label: string) => parseManifest(name, parse(`${head}spawns:\n  label: "${label}"\n`));

test("a spawns label is one key=value naming the office and the package's namespace", () => {
  expect(manifest("aws-emulator", "namespace: floci\n", "floci_namespace=office-${OFFICE_NAME}-floci")).toMatchObject(Result.succeed({ spawns: { label: "floci_namespace=office-${OFFICE_NAME}-floci" } }));
  expect(Result.isSuccess(manifest("tool", "", "io.example.owner=${OFFICE_NAME}.tool"))).toBe(true);

  const officeError = ["spawns.label: its value must hold ${OFFICE_NAME} once and nothing else to interpolate, so it names only this office's resources"];

  // A fixed value would match the same tool's resources in every other office.
  expect(manifest("tool", "", "tool_namespace=tool")).toEqual(Result.fail(officeError));
  expect(manifest("tool", "", "tool_namespace=${OFFICE_NAME}-${OFFICE_NAME}-tool")).toEqual(Result.fail(officeError));
  expect(manifest("tool", "", "tool_namespace=${OFFICE_NAME}-${TOOL_PORT}-tool")).toEqual(Result.fail(officeError));

  // Without the namespace, another package of the office could declare the same label.
  const namespaceError = ["spawns.label: its value must name the package's namespace (its name unless it sets namespace:) as a part between - _ or ., such as office-${OFFICE_NAME}-tool"];

  expect(manifest("tool", "", "tool_namespace=office-${OFFICE_NAME}")).toEqual(Result.fail(namespaceError));
  expect(manifest("tool", "", "tool_namespace=office-${OFFICE_NAME}-toolbox")).toEqual(Result.fail(namespaceError));
  expect(manifest("aws-emulator", "namespace: floci\n", "ns=office-${OFFICE_NAME}-aws-emulator")).toEqual(Result.fail(namespaceError));

  // Compose's own project label would match the office's own containers.
  expect(manifest("tool", "", "com.docker.compose.project=office-${OFFICE_NAME}-tool")).toMatchObject(Result.fail(["spawns.label: must not use a com.docker. key, which Docker and Compose set themselves"]));

  for (const label of ["office-${OFFICE_NAME}-tool", "a=b=office-${OFFICE_NAME}-tool", "a=office-${OFFICE_NAME}-tool b=c", "=office-${OFFICE_NAME}-tool"]) {
    expect(manifest("tool", "", label)).toMatchObject(Result.fail([expect.stringContaining("must be one key=value label")]));
  }

  expect(spawnsLabel("floci_namespace=office-${OFFICE_NAME}-floci", "personal")).toBe("floci_namespace=office-personal-floci");
});

test("a sweep removes only what carries a declared label: containers before Compose, networks after, and keeps volumes", () => {
  const ours = "floci_namespace=office-t-floci";

  const found: Array<Spawned> = [
    { kind: "network", name: "office-t-floci-vpc-1", label: ours },
    { kind: "container", name: "office-t-floci-ec2-b", label: ours },
    { kind: "container", name: "office-t-floci-ec2-a", label: ours },
    { kind: "container", name: "office-t-floci-ec2-a", label: ours },
    { kind: "volume", name: "floci-aws-office-t-floci-ec2-volumes", label: ours },
    // Another install's resources, listed by mistake, stay.
    { kind: "container", name: "eks-lab-node", label: "floci_namespace=eks-lab" },
    { kind: "network", name: "eks-lab-vpc", label: "floci_namespace=eks-lab" },
  ];

  expect(planSweep([ours], found)).toEqual({
    containers: ["office-t-floci-ec2-a", "office-t-floci-ec2-b"],
    networks: ["office-t-floci-vpc-1"],
    kept: ["floci-aws-office-t-floci-ec2-volumes"],
  });

  expect(planSweep([], found)).toEqual({ containers: [], networks: [], kept: [] });
});

test("office up keeps a package's spawns label beside its applied copy and hands it over once the package leaves", async () => {
  const office = join(dir, "office");
  const label = join(office, "state/packages/tool/spawns.label");

  write(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: state\npackages:\n  - name: tool\n  - name: plain\n");
  writePackage(join(office, "packages/tool/office.ts"), definitionText('{ spawns: { label: "tool_ns=office-${OFFICE_NAME}-tool" } }'));
  write(join(office, "packages/tool/compose.yaml"), "services:\n  tool:\n    image: busybox\n");
  writePackage(join(office, "packages/plain/office.ts"), definitionText("{}"));
  write(join(office, "packages/plain/compose.yaml"), "services:\n  plain:\n    image: busybox\n");

  expect(await applyServices(await readOffice(office), false)).toEqual([]);
  expect(readFileSync(label, "utf8")).toBe("tool_ns=office-t-tool\n");
  expect(await run(appliedSpawns(await readOffice(office)))).toEqual(new Map([["tool", "tool_ns=office-t-tool"]]));

  // A changed label waits with its compose file for --upgrade: it describes what the applied copy runs.
  writePackage(join(office, "packages/tool/revised.ts"), definitionText('{ spawns: { label: "tool_ns=${OFFICE_NAME}.tool" } }'));
  write(join(office, "packages/tool/compose.yaml"), "services:\n  tool:\n    image: busybox:1\n");
  await applyServices(await readOffice(office), false);
  expect(readFileSync(label, "utf8")).toBe("tool_ns=office-t-tool\n");
  await applyServices(await readOffice(office), true);
  expect(readFileSync(label, "utf8")).toBe("tool_ns=t.tool\n");

  // Once the package leaves office.yaml, its label comes back for the sweep and its state goes.
  write(join(office, "office.yaml"), "name: t\nopencode: { mode: host, url: http://127.0.0.1:49374 }\nstate: state\npackages:\n  - name: plain\n");
  expect(await applyServices(await readOffice(office), false)).toEqual(["tool_ns=t.tool"]);
  expect(existsSync(label)).toBe(false);
  expect(await run(appliedSpawns(await readOffice(office)))).toEqual(new Map());
});
