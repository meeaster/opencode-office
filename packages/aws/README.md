# aws

An `office` package for working with AWS: the AWS CLI on every machine the office manages, and as options the AWS SAM CLI, the AWS CDK CLI and a local AWS emulator. The emulator is [Floci](https://github.com/floci-io/floci), an open-source emulator of the AWS APIs, with its web console, so people and agents can test against S3, SQS, DynamoDB, Lambda, EC2 and the rest without a real account; sessions get its `floci` skill.

## Install

In `office.ts`, add `import { Aws } from "@office/core/aws"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Aws();                                   // the AWS CLI only
yield* Aws({ sam: true, cdk: true, emulator: true }); // everything
```

Run `office sync`, then commit the tool pins in `office.lock`. Sync manages the read-only copy in `.office/packages/aws/`. With the emulator on, run `office up` to start Floci and its console.

| Setting | |
|---|---|
| `sam` | Install the AWS SAM CLI (`sam`, mise's `aws-sam-cli`, at least 1.175.0); `false` by default |
| `cdk` | Install the AWS CDK CLI (`cdk`, `npm:aws-cdk`, at least 2.1150.0), which runs on the machine's Node.js; `false` by default |
| `emulator` | Run Floci and its console as package services, register the `floci` skill in sessions and add Floci's source reference; `false` by default. The settings below apply only while it is on |
| `port` | The loopback port the AWS endpoint is published on; `4566` by default. Floci listens on the same port inside its container. The endpoint is `http://localhost.floci.io:<port>`; `http://localhost:<port>` also works |
| `ui_port` | The loopback port of the console; `4500` by default. The browser opens it at `http://floci.localhost:<ui_port>` (or `http://localhost:<ui_port>`) |
| `storage` | Floci's [storage mode](https://floci.io/floci/configuration/storage/): `memory` (the default: a restart starts empty), `persistent`, `hybrid` or `wal`, which keep state in the `floci-data` volume |
| `source_reference` | Include Floci's `main` branch under `references/floci/` (default `true`) |

The AWS CLI is always required. Each tool is a shared tool at the version the package was tested with as its floor; `office bump` and `office upgrade-tools` move it, and sync only raises it to the version the package declares.

Turning the emulator on changes nothing about ordinary `aws`, `sam` and `cdk` calls: the package sets no endpoint or credentials for the office, so they reach whatever AWS account the machine is configured for. Sessions aim a call at Floci on purpose, per command or test run (see the skill).

Turning `emulator` off and running `office sync` removes the skill and the reference listing (any checkout stays on disk); the next `office up` stops `floci` and `floci-ui` and removes what Floci started (see "Cleaning up"), keeping the `floci-data` volume. The package declares `servicesSetting: "emulator"`, so Office counts its `compose.yaml` only while the emulator is on. Turning it back on applies the package's current `compose.yaml` as new, without the backup `office up --upgrade` takes: if a newer `@office/core` changed Floci's release meanwhile, a persistent `floci-data` volume is not backed up across that cycle. Back it up yourself first, or upgrade with `office up --upgrade` while the emulator is on.

If the `references` package's settings already declare `floci`, either keep that declaration and set
`yield* Aws({ emulator: true, source_reference: false })`, or remove the owner declaration to adopt
the package's URL, ref and description. Then run `office sync`. Duplicate claims fail the references
package's sync, even if their URLs match. Turning off the reference leaves any checkout on disk. The
package's access declaration (`access.ts`) names the Floci repository while the emulator and the
reference are on, so `office setup` reads it before the first clone.

Run `office sync` after editing settings. Sessions pick up the new settings when OpenCode reloads the delivered plugin; run `office up` to apply them to Floci.

## Adopting it in place of `aws-emulator`

`aws` replaces the `aws-emulator` package; Office has no alias for the old name. Sync refuses to withdraw a package whose services `office up` applied, so an office that selected `AwsEmulator(...)` stops them first:

1. Run `office up` first if the office's packages were reinstalled since the last one (`office down` refuses its shutdown hooks with `installed graph changed` otherwise), then `office down`. It stops `floci` and `floci-ui` and removes what Floci started (see "Cleaning up"). Then remove the applied copy, `<state>/packages/aws-emulator/` in the office's state folder (`office.ts`'s `state`, else `~/.local/share/office/<name>`).
2. In `office.ts`, replace `import { AwsEmulator } from "@office/core/aws-emulator"` with `import { Aws } from "@office/core/aws"`, and `yield* AwsEmulator({ ... })` with `yield* Aws({ emulator: true, ... })`, keeping the same `port`, `ui_port`, `storage` and `source_reference`. Remove a hand-made mise pin of `aws-sam-cli` or `npm:aws-cdk` if you turn on `sam` or `cdk`, so the office's shared tool is the one installed.
3. Run `office sync`, then commit `office.lock`. The `floci` reference's owner becomes `aws`, and the plugin's bundle moves from `.opencode/plugins/aws-emulator` to `.opencode/plugins/aws`.
4. Run `office up`, which applies the package's `compose.yaml` as a new package's. The namespace is still `floci`, so the `floci-data` volume, the `FLOCI_*` variables and the `floci_namespace=office-<office name>-floci` label carry over; with `memory` storage, Floci starts empty either way.
5. Run `office check`. `<state>/data/secrets/generated/aws-emulator.env`, which `office up` wrote for the old package's services, is unused; remove it by hand.

## One endpoint name

`localhost.floci.io` and every name under it resolve to `127.0.0.1` in public DNS, so on the host the endpoint reaches the published port, and AWS clients can use virtual-hosted names such as `<bucket>.s3.localhost.floci.io`. On the compose network the `floci` service answers to the alias `localhost.floci.io`, and Floci listens on the published port there too, so the same endpoint works from the office's other services. Floci advertises that name (`FLOCI_BASE_URL`), so the URLs it returns, an SQS `QueueUrl` for one, work from both sides.

Two limits, both checked with Floci 2.5.0:

- A Docker alias isn't a wildcard: in another service's container, `<bucket>.s3.localhost.floci.io` resolves through public DNS to the container's own loopback. Use path-style S3 there, which the AWS CLI already does with an endpoint. Containers Floci starts (Lambda, ECS, EC2) resolve every name under `localhost.floci.io` through Floci's own DNS.
- The name resolves to `::1` as well as `127.0.0.1`, while the port is published on `127.0.0.1` only. curl and the AWS CLI try `::1`, are refused at once and connect over IPv4.

Floci needs no real credentials: sessions pass `AWS_ENDPOINT_URL` and `test` keys per command or test run (see the skill), never office-wide, as the same machine may hold real AWS credentials.

## What it holds

| Path | |
|---|---|
| `compose.yaml` | The `floci` service (`floci/floci:2.5.0`) and the `floci-ui` console (`floci/floci-ui:0.7.0`), both pinned by digest, and the `floci-data` volume. Floci gets the host's Docker socket, its own console launcher off (the console is `floci-ui`), every loopback bind-address setting it documents, and the resource namespace `office-<office name>-floci`, which prefixes and labels (`floci_namespace`) everything it starts, so it never collides with another Floci on the same Docker daemon. EC2's port-forwarding sidecar, which Floci would pull as `alpine/socat:latest`, is pinned by digest. Service images Floci chooses per resource (RDS's Postgres, EKS's k3s, MSK's Redpanda and the like) are left at Floci's defaults |
| `office.ts` | The settings above, `aws-cli` (and `aws-sam-cli` and `npm:aws-cdk` when on) as package tools at the versions they were tested with, and, gated on `emulator`, the plugin, the source reference, the services (`servicesSetting`) and the `spawns` label Floci puts on what it starts (see "Cleaning up") |
| `plugin/index.ts` | The OpenCode plugin, delivered only while the emulator is on and bundled into `.opencode/plugins/aws`. It registers the skill below with this office's endpoint, console address and storage mode |
| `skills/floci/` | The skill every session gets with the emulator on: pointing the CLI and SDKs at Floci without touching real AWS, health and reset, EC2 instances, and where Floci's docs are |

Services Floci reaches through proxies inside its own container (RDS, ElastiCache, MemoryDB, Neptune) listen on ports this package doesn't publish: they answer on the compose network at `floci:<port>`, not on the host.

## Security

Floci is an unauthenticated API that accepts any credentials. The package publishes its endpoint and console on `127.0.0.1` only, but:

- **Floci controls the host's Docker.** It gets `/var/run/docker.sock`, which Lambda, RDS, ElastiCache, ECS and EC2 need, and anything with that socket can start a container with the host's filesystem mounted. Anyone who can call the endpoint can make Floci start containers.
- **EC2 instance containers run privileged**, and systemd-based guests get the host kernel's modules folder, so user data or an AMI can load kernel modules into the host. Run only workloads you would run on the host itself.
- **Some ports are published on every interface, not loopback.** Floci 2.5.0 has no bind-address setting for EC2 instance SSH (host ports 2200–2299) or security-group ports (30000–30999, one `socat` sidecar per opened port); Docker publishes them on `0.0.0.0` and `[::]`, which was checked with a running instance. Floci's docs describe the same direct binding for EKS API servers (6500–6599), OpenSearch (9400–9499) and Amazon MQ (5672–5699, 15672–15699). On a machine reachable from other networks, firewall those ranges or keep such resources off. `FLOCI_SERVICES_EC2_PUBLISH_SECURITY_GROUP_PORTS=false` (set in the office's own `compose.yaml` for the `floci` service) stops only the security-group ports; SSH ports are still published.

## Cleaning up

What Floci itself starts isn't part of the compose project: containers (EC2 instances, the `socat` sidecars of security-group ports, Lambda, RDS and the rest), the Docker networks backing EC2 VPCs, and volumes such as `floci-aws-<namespace>-ec2-volumes`. Floci labels each one `floci_namespace=office-<office name>-floci`, which the package declares as its `spawns` label, so `office down`:

1. removes every container with the label, running or stopped, before stopping the office's services, so none keeps Compose from removing the office's network;
2. stops `floci` and `floci-ui` as for every package;
3. removes every network with the label.

So **EC2 instances don't survive `office down`**, in any storage mode: a persistent mode keeps Floci's records of them, but their containers are gone. The volumes stay, as `floci-data` does: they hold EBS volumes and the databases of persistent storage modes. Nothing in `office` removes a package's volumes; delete them with `docker volume rm` once you no longer want them (`docker volume ls --filter label=floci_namespace=office-<office name>-floci` lists Floci's).

Turning `emulator` off, or removing the package from `office.ts`, and running `office sync` then `office up` does the same for it. Stopping only its services by hand (`docker compose stop`) leaves what Floci started; `office check` warns about such containers and networks while `floci` and `floci-ui` are stopped, and `office down` removes them. Floci's docs say it also removes, when it next starts, the instance containers and VPC networks of its own that its state no longer holds.

## Upgrading Floci

The releases are pinned in `compose.yaml`, so a new `@office/core` installation with a newer Floci changes it in `.office/packages/aws/` on `office sync`. `office up` keeps running the applied copy until `office up --upgrade`, which backs up `floci-data` and starts the new release.
