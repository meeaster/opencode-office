// Docker resources a package's services create themselves through the Docker socket, which
// `docker compose down` knows nothing of. A package declares the label they carry as `spawns`;
// `office up` keeps it, interpolated, beside the applied copy of the package's
// compose file (src/features/compose/package-services.ts), so it is still known once the package leaves office.yaml.
//
// A sweep removes the labelled containers before Compose stops the package's services, since a
// running one attached to the office's network keeps Compose from removing that network, then the
// labelled networks once Compose is done. Labelled volumes stay, as the package's own named
// volumes do: nothing in office removes a package's data.
import { Effect } from "effect";

import { say, warn } from "../../report/index.ts";
import { runCommand } from "../tools/process.ts";

type SpawnedKind = "container" | "network" | "volume";

/** One Docker resource found by one of the labels. */
export type Spawned = { kind: SpawnedKind; name: string; label: string };

/** What a sweep removes, in order: containers before Compose stops the services, networks after; volumes stay. */
export type Sweep = { containers: Array<string>; networks: Array<string>; kept: Array<string> };

/**
 * What to remove of `found`, a listing of labelled resources: only what carries one of `labels`,
 * each once, in name order.
 */
export function planSweep(labels: Array<string>, found: Array<Spawned>): Sweep {
  const wanted = new Set(labels);
  const names = (kind: SpawnedKind) => [...new Set(found.flatMap((item) => (item.kind === kind && wanted.has(item.label) ? [item.name] : [])))].sort();

  return { containers: names("container"), networks: names("network"), kept: names("volume") };
}

/** Whether a sweep has nothing to remove. */
export function sweepIsEmpty(sweep: Sweep): boolean {
  return sweep.containers.length === 0 && sweep.networks.length === 0;
}

/** The docker command that lists one kind of resource with a label, by name. */
const listing: Record<SpawnedKind, (label: string) => Array<string>> = {
  container: (label) => ["ps", "--all", "--filter", `label=${label}`, "--format", "{{.Names}}"],
  network: (label) => ["network", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"],
  volume: (label) => ["volume", "ls", "--filter", `label=${label}`, "--format", "{{.Name}}"],
};

const docker = (args: Array<string>) => runCommand(["docker", ...args]).pipe(Effect.map(({ status, stdout, stderr }) => ({ ok: status === 0, output: `${stdout}${stderr}`.trim() })));

/** The resources Docker holds with each of `labels`; `errors` says what couldn't be listed. */
export const listSpawned = Effect.fn("packageSpawns.listSpawned")(function* (labels: Array<string>) {
  const found: Array<Spawned> = [];
  const errors: Array<string> = [];

  for (const label of labels) {
    for (const kind of ["container", "network", "volume"] as const) {
      const result = yield* docker(listing[kind](label));

      if (!result.ok) {
        errors.push(`couldn't list ${kind}s labelled ${label}: ${result.output}`);

        continue;
      }

      for (const name of result.output.split("\n").filter(Boolean)) {
        found.push({ kind, name, label });
      }
    }
  }

  return { found, errors };
});

/** Removes each of `names` with `docker <args> <name>`; succeeds with one line per failure. */
const remove = Effect.fnUntraced(function* (kind: SpawnedKind, args: Array<string>, names: Array<string>) {
  const failures: Array<string> = [];

  for (const name of names) {
    const result = yield* docker([...args, name]);

    if (result.ok) {
      yield* say(`removed the ${kind} ${name}`, "office: ");
    } else {
      failures.push(`couldn't remove the ${kind} ${name}: ${result.output}`);
    }
  }

  return failures;
});

/**
 * Starts a sweep of `labels` around a Compose command: lists what carries them and removes the
 * containers now. Succeeds with what removes the networks once Compose is done. Docker failures
 * are warnings, so Compose still runs.
 */
export const sweepSpawned = Effect.fn("packageSpawns.sweepSpawned")(function* (labels: Array<string>, why: string) {
  if (labels.length === 0) {
    // @effect-diagnostics-next-line returnEffectInGen:off -- succeeds with the network removal, which the caller runs after Compose
    return Effect.void;
  }

  const { found, errors } = yield* listSpawned(labels);
  const sweep = planSweep(labels, found);

  const report = (failures: Array<string>) => {
    const text = `${why}: ${failures.join("; ")}`;

    return failures.length > 0 ? warn(text, `office: ${text}`) : Effect.void;
  };

  yield* report([...errors, ...yield* remove("container", ["rm", "--force"], sweep.containers)]);

  // @effect-diagnostics-next-line returnEffectInGen:off -- succeeds with the network removal, which the caller runs after Compose
  return Effect.gen(function* () {
    yield* report(yield* remove("network", ["network", "rm"], sweep.networks));

    if (sweep.kept.length > 0) {
      yield* say(`kept the volumes ${sweep.kept.join(", ")}, as package volumes are`, "office: ");
    }
  });
});
