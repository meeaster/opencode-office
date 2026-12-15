import { Effect, Option, Result } from "effect";
import { Package } from "@office/core/sdk";
import type { CheckInputs, Problem } from "@office/core/sdk";
import { decryptCommand, get, remove, set, toolsOf } from "./commands.ts";
import { declaredSecrets, officeOwner, Settings } from "./declared.ts";
import { isEnvironment, isGenerated, secrets } from "./handles.ts";
import { officeEnvironment } from "./environment.ts";
import { list } from "./list.ts";
import { decrypts, ownerFile, providedFolder, storedNames, storedOwners } from "./store.ts";

/** How a check line names an owner's secret: the office's, or a package's. */
const whose = (owner: string, name: string) => `${owner === officeOwner ? "the office's" : `package ${owner}'s`} secret ${name}`;

/**
 * For every owner with a declaration or a store in `secrets/provided/`: a warning for each provided
 * secret its store doesn't hold and each value it holds that nothing declares, from the plain key
 * names, and a failure for a store this machine can't decrypt. Environment secrets the same way,
 * against the shared environment file, checking names only.
 */
const check = ({ office, entries, settings, machineData }: CheckInputs<Settings>) => Effect.gen(function* () {
  const declared = declaredSecrets(entries, settings);
  const stores = yield* storedOwners(office.dir);
  const owners = [...new Set([...declared.map(entry => entry.owner), officeOwner, ...stores.owners])];
  const problems: Array<Problem> = stores.strays.map(name => ({ level: "warning", message: `${providedFolder}/${name} isn't an owner's store (<package>.enc.json, or office.enc.json); move it out of ${providedFolder}/` }));

  for (const owner of owners) {
    const provided = declared.filter(entry => entry.owner === owner && !isGenerated(entry.secret) && !isEnvironment(entry.secret)).map(entry => entry.secret.name);
    const stored = yield* storedNames(office.dir, ownerFile(owner));
    const names = Option.getOrElse(stored, (): ReadonlyArray<string> => []);

    for (const name of provided.filter(name => !names.includes(name))) {
      problems.push({ level: "warning", message: `${whose(owner, name)} is not provided; run: office secrets set ${owner} ${name}` });
    }

    if (Option.isNone(stored)) {
      continue;
    }

    for (const name of names.filter(name => !provided.includes(name))) {
      problems.push({ level: "warning", message: `${whose(owner, name)} is stored but nothing declares it; run: office secrets remove ${owner} ${name}` });
    }

    const tools = yield* Effect.result(toolsOf(office.dir, machineData));
    const locked = (why: string) => `${owner === officeOwner ? "the office's" : `package ${owner}'s`} secrets in ${ownerFile(owner)} can't be decrypted here: ${why}`;

    if (Result.isFailure(tools)) {
      problems.push({ level: "failed", message: locked(tools.failure.message) });
    } else if (!(yield* decrypts(office.dir, ownerFile(owner), tools.success))) {
      problems.push({ level: "failed", message: locked(`this machine has no age identity for it; on a machine that can decrypt it, add this machine's recipient (age-keygen -y <identity>) to .sops.yaml and run: sops updatekeys ${ownerFile(owner)}`) });
    }
  }

  const environment = declared.filter(entry => isEnvironment(entry.secret));
  const file = settings.server;

  if (file === undefined) {
    for (const { owner, secret } of environment) {
      problems.push({ level: "warning", message: `${whose(owner, secret.name)} is declared env: true, but office.ts names no secrets.server file to keep it in: set secrets.server to secrets/server.enc.json` });
    }

    return problems;
  }

  const held = Option.getOrElse(yield* storedNames(office.dir, file), (): ReadonlyArray<string> => []);
  const injected = new Set(environment.map(entry => entry.secret.name));

  for (const { owner, secret } of environment.filter(entry => !held.includes(entry.secret.name))) {
    problems.push({ level: "warning", message: `${whose(owner, secret.name)} is not provided; run: office secrets set ${owner} ${secret.name}` });
  }

  for (const name of held.filter(name => !injected.has(name))) {
    problems.push({ level: "warning", message: `${file} holds ${name}, which nothing declares; run: office secrets remove office ${name}, or declare it with env: true` });
  }

  return problems;
});

export default Package.define({
  settings: Settings,
  commands: {
    "secrets set": set,
    "secrets get": get,
    "secrets remove": remove,
    "secrets list": list,
    "secrets decrypt": decryptCommand,
  },
  setup: ctx => Effect.gen(function* () {
    yield* ctx.registry(secrets);
    yield* ctx.registry(secrets.stores);
    yield* ctx.registry(officeEnvironment);
    const { server, entries } = ctx.settings;
    if (server) {
      yield* secrets.stores.add(ctx, { path: server });
    }
    yield* officeEnvironment.add(ctx, { ...(server && { file: server }), names: entries.filter(isEnvironment).map(entry => entry.name) });
  }),
  check,
});
