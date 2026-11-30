import { Effect, Option } from "effect";
import { type CheckInputs, Package, type Problem } from "@office/sdk";
import { decryptCommand, get, remove, set, toolsOf } from "./commands.ts";
import { declaredSecrets, officeOwner, Settings } from "./declared.ts";
import { isGenerated, secrets } from "./handles.ts";
import { decrypts, ownerFile, providedFolder, storedNames, storedOwners } from "./store.ts";

/** How a check line names an owner's secret: the office's, or a package's. */
const whose = (owner: string, name: string) => `${owner === officeOwner ? "the office's" : `package ${owner}'s`} secret ${name}`;

/**
 * For every owner with a declaration or a store in `secrets/provided/`: a warning for each provided
 * secret its store doesn't hold and each value it holds that nothing declares, from the plain key
 * names, and a failure for a store this machine can't decrypt. Never a value.
 */
const check = ({ office, entries, settings, machineData }: CheckInputs<Settings>) => Effect.gen(function* () {
  const declared = declaredSecrets(entries, settings);
  const stores = yield* storedOwners(office.dir);
  const owners = [...new Set([...declared.map(entry => entry.owner), officeOwner, ...stores.owners])];
  const problems: Problem[] = stores.strays.map(name => ({ level: "warning", message: `${providedFolder}/${name} isn't an owner's store (<package>.enc.json, or office.enc.json); move it out of ${providedFolder}/` }));

  for (const owner of owners) {
    const provided = declared.filter(entry => entry.owner === owner && !isGenerated(entry.secret)).map(entry => entry.secret.name);
    const stored = yield* storedNames(office.dir, owner);
    const names = Option.getOrElse(stored, (): readonly string[] => []);

    for (const name of provided.filter(name => !names.includes(name))) problems.push({ level: "warning", message: `${whose(owner, name)} is not provided; run: office secrets set ${owner} ${name}` });

    if (Option.isNone(stored)) continue;

    for (const name of names.filter(name => !provided.includes(name))) problems.push({ level: "warning", message: `${whose(owner, name)} is stored but nothing declares it; run: office secrets remove ${owner} ${name}` });

    const tools = yield* Effect.result(toolsOf(office.dir, machineData));
    const locked = (why: string) => `${owner === officeOwner ? "the office's" : `package ${owner}'s`} secrets in ${ownerFile(owner)} can't be decrypted here: ${why}`;

    if (tools._tag === "Failure") problems.push({ level: "failed", message: locked(tools.failure.message) });
    else if (!(yield* decrypts(office.dir, owner, tools.success))) problems.push({ level: "failed", message: locked(`this machine has no age identity for it; on a machine that can decrypt it, add this machine's recipient (age-keygen -y <identity>) to .sops.yaml and run: sops updatekeys ${ownerFile(owner)}`) });
  }

  return problems;
});

export default Package.define({
  settings: Settings,
  commands: {
    "secrets set": set,
    "secrets get": get,
    "secrets remove": remove,
    "secrets decrypt": decryptCommand,
  },
  setup: ctx => ctx.registry(secrets),
  check,
});
