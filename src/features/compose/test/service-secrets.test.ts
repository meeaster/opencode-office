import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Effect, Redacted } from "effect";

import { compose } from "../../../commands/compose.ts";
import type { DesiredProject } from "../../../desired.ts";
import { preparePackageServices } from "../package-services.ts";
import { removeServiceFiles } from "../../../../packages/secrets/service.ts";
import { storeValue } from "../../../../packages/secrets/store.ts";
import { identity, recipient, sopsConfig } from "../../../../packages/secrets/test/sops.fixture.ts";
import { failureOf, run } from "../../../../test/support/effect.ts";
import { readUnit, unitMise, unitPackage, unitProject, writeUnit } from "../../../../test/support/typed-unit.ts";

const applyServices = ({ office, gather }: Pick<DesiredProject, "office" | "gather">) =>
  run(preparePackageServices(office, false, gather).pipe(Effect.flatMap(services => services.apply)));

let dir: string;
let root: string;
let state: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-service-secrets-"));
  root = join(dir, "office");
  state = join(dir, "state");
  recipient();
  mkdirSync(root, { recursive: true });
  sopsConfig(root);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const store = (name: string, value: string) => run(storeValue(root, "secrets/provided/vault.enc.json", name, Redacted.make(value), { sops: "sops", identity: identity() }));

/** A package vault with a service and a service secret VAULT_PASSWORD, which `declared` turns off. */
function vault(declared = true) {
  writeUnit(root, { packages: ["vault"] });
  unitPackage(root, "vault", declared ? '{ setup: ctx => secrets.add(ctx, { name: "VAULT_PASSWORD", label: "Vault password", service: true }) }' : "{}", 'import { secrets } from "@office/core/secrets/handles";', ["secrets"]);
  write(join(root, "packages/vault/compose.yaml"), "services:\n  vault:\n    image: busybox\n    secrets: [vault-password]\nsecrets:\n  vault-password:\n    file: ${VAULT_PASSWORD_FILE}\n");
}

const folder = () => join(state, "data/secrets/service/vault");
const files = () => existsSync(folder()) ? readdirSync(folder()) : [];
const paths = () => readFileSync(join(state, "packages/vault/secret-files.env"), "utf8");

test("office up writes each service secret to a private file of its own, exactly, and names its path for the compose file", async () => {
  const value = "it's $HOME # not a comment\nsecond line";

  vault();
  await store("VAULT_PASSWORD", value);
  await applyServices(await readUnit(root));

  const [file] = files();
  const path = join(folder(), file);

  expect(files()).toHaveLength(1);
  expect(readFileSync(path, "utf8")).toBe(value);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(folder()).mode & 0o777).toBe(0o700);
  expect(paths()).toBe(`VAULT_PASSWORD_FILE='${path}'\n`);
});

test("a new value gets a new path and the old file goes; a dropped declaration removes the package's files; removing every package's files leaves none", async () => {
  vault();
  await store("VAULT_PASSWORD", "first");
  await applyServices(await readUnit(root));
  const first = paths();

  await applyServices(await readUnit(root));
  expect(paths()).toBe(first);

  await store("VAULT_PASSWORD", "second");
  await applyServices(await readUnit(root));
  expect(paths()).not.toBe(first);
  expect(files()).toHaveLength(1);
  expect(readFileSync(join(folder(), files()[0]), "utf8")).toBe("second");

  await run(removeServiceFiles(join(state, "data/secrets")));
  expect(existsSync(folder())).toBe(false);

  await applyServices(await readUnit(root));
  expect(files()).toHaveLength(1);

  vault(false);
  await applyServices(await readUnit(root));
  expect(existsSync(folder())).toBe(false);
  expect(paths()).toBe("");
});

test("a service secret that isn't provided stops office up before anything is applied", async () => {
  vault();
  const error = await failureOf(preparePackageServices((await readUnit(root)).office, false, (await readUnit(root)).gather));

  expect(error.message).toBe("package vault's service secret VAULT_PASSWORD is not provided, so its services can't start; run: office secrets set vault VAULT_PASSWORD");
  expect(existsSync(join(state, "packages/vault"))).toBe(false);
  expect(existsSync(join(state, "data/secrets"))).toBe(false);
});

test("a service secret's file variable can't be a setting's variable", async () => {
  writeUnit(root, { packages: [{ name: "vault", settings: { password_file: "x" } }] });
  unitPackage(root, "vault", '{ settings: Schema.Struct({ password_file: Schema.String }), setup: ctx => secrets.add(ctx, { name: "VAULT_PASSWORD", label: "Vault password", service: true }) }', 'import { secrets } from "@office/core/secrets/handles";', ["secrets"]);

  expect((await failureOf(unitProject(root).pipe(Effect.provide(unitMise(root))))).message).toContain("VAULT_PASSWORD: its file's variable, VAULT_PASSWORD_FILE, is also the variable of one of the package's settings");
});

test.skipIf(Bun.which("docker") === null)("Compose mounts the service secret's file despite a conflicting shell variable", async () => {
  const before = process.env.VAULT_PASSWORD_FILE;

  vault();
  await store("VAULT_PASSWORD", "from the store");
  const project = await readUnit(root);
  await applyServices(project);
  process.env.VAULT_PASSWORD_FILE = "/elsewhere";

  try {
    const config = JSON.parse(await run(compose(project.office, ["config", "--format", "json"], { capture: true })));

    expect(config.secrets["vault-password"].file).toBe(join(folder(), files()[0]));
  } finally {
    if (before === undefined) {
      delete process.env.VAULT_PASSWORD_FILE;
    } else {
      process.env.VAULT_PASSWORD_FILE = before;
    }
  }
});