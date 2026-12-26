# Secrets, containers and connected apps

Start with the [configuration template](README.md). Keep the configuration flake separate from the workspace. All Nix options, app settings, plugin bundles, Compose sources and `current.json` are public to store readers. Only put **public data** there. Keep credentials, account links, private endpoints, state and mutable app sources outside the flake. Ignore `.office/` in workspace Git.

A minimal `office.nix` addition (inside the module's outer braces):

```nix
office.policy.sources.registries = [ "ghcr.io" ];
office.executor = {
  enable = true;
  catalogApps = [ "whoop" ];
};
```

First declare the exact [Executor image](../../nix/tests/fixtures/engine-image.json) in the [consumer ledger](acquisition.md), obtain an eligible registry observation, and admit the candidate. Switch the Home Manager generation. With Docker Compose v2 already available on PATH, in the owner's terminal:

```sh
office secrets init
office compose up
read -rp 'Owner email: ' EXECUTOR_OWNER_EMAIL
export EXECUTOR_OWNER_EMAIL
office apps setup
unset EXECUTOR_OWNER_EMAIL
office apps plan
office apps link  # only after independent installation and source verification
office compose status
office apps check
```

This initializes a **new** Executor on `http://localhost:41440` and checks for a separately installed catalog app. Office blocks catalog and server-side dependency installation. Complete its account connection in the dashboard. Existing accounts require a working local key or the encrypted owner login. Neither switching nor `compose up` creates accounts, installs apps or deploys code. Docker Desktop or an equivalent setup must make `host.docker.internal` reach host services for apps that use them.

## Commands and state

| Old operation | Nix edition |
|---|---|
| `secrets` package, `setup --generate-age-key` | `office.secretStore.enable = true;` then `office secrets init` creates or validates the private identity, printing its **public** recipient. Default `~/.config/sops/age/keys.txt`; `identity` must be an absolute runtime string outside workspace, state and store. |
| `secrets set/get/remove/list/decrypt` | `office secrets set owner NAME` reads a hidden line or stdin. `get owner.NAME` and `decrypt secrets/provided/owner.enc.json` write plaintext to stdout; use a private pipe. `remove owner.NAME` also removes undeclared stored entries. `list` prints declarations, not values. |
| Shared server environment, `service: true`, generated secrets | Explicit `file = true` and `office secrets apply` for private runtime paths (`office.secrets."owner.NAME".path`); `office secrets clear` removes that delivery. Select just the needed secret in `office.agent.mcp.<id>.secretEnv`. No implicit server-wide export. For Compose use `secretFiles` or `generated` below. |
| `up`, `up --upgrade`, `down` for Compose | `office compose up`, `office compose up --upgrade`, `office compose down`. Or use `office up [--upgrade]`, `office down`, `office release`, `office status`, `office check` for both Compose and host units. Set `office.compose.dockerDirectory` if Docker lives outside `/usr/bin` during withdrawal. `office compose status` reports desired groups, applied groups and running service names. `office compose check` fails on pending changes, missing processes or failed Executor health. |
| `executor setup`, `executor credentials` | `office apps setup` creates or recovers the local key. `office apps credentials [--password-only]` reveals the stored login offline, only for the owner's terminal. `EXECUTOR_TOKEN` overrides the key for API operations; an invalid override fails. |
| `apps deploy`, `apps adopt ID` | `office apps deploy` is blocked before API access. `office apps adopt ID` reads an installed app. `office apps check` compares desired uploads with active source using reads only. |
| `sync`, rollback, release | Switch generations for desired state. Reconcile group removals with `office up`. Disabling the entire provider stops its recorded project during activation. Use `office release` to stop services and clear delivered plaintext in `secrets/files` before dropping the claim. Encrypted files and the identity stay. For a configuration withdrawal without release run `office secrets clear` first. Keep the same office name and state root. Rollback does not undo data migrations, accounts, remote deployments or generated credentials. |

`office.secretStore.entries."worker.PASSWORD" = {};` declares a provided value. Optional `pattern` is a JavaScript regular expression. SOPS JSON lives at `secrets/provided/worker.enc.json` under `office.dir`. Set `office.secretStore.directory = "secrets";` to use `secrets/worker.enc.json` for both commands and plugin watches. Stage ciphertext at both paths before switching, and retain the old paths for rollback. Writes verify decryption before replacing it. Git can share ciphertext and public recipients. Set `office.secretStore.recipients` to a list including the current **and** new machines' public age keys, switch, then `office secrets rekey worker.PASSWORD` (once per owner file) and `office apps rekey` for the Executor owner file. Verify the new identity before removing the old recipient and rekeying again. With no list, writes target only this machine. Rotate provided values with `set`, reapply service changes with `compose up`; GitHub and Doop plugins watch encrypted files. A running process can retain its old value until reloaded.

```nix
office.secretStore = {
  enable = true;
  entries = {
    "worker.PASSWORD" = {};
    "worker.SESSION_KEY".generate = "hex";
  };
};
office.compose = {
  enable = true;
  services.worker = {
    source = ./worker.yaml;
    secretFiles.PASSWORD_FILE = "worker.PASSWORD";
    generated.SESSION_KEY = "worker.SESSION_KEY";
  };
};
```

Use a trusted, self-contained Compose file. Bind `${PASSWORD_FILE}:/run/password:ro` in `volumes`; the variable is a pathname. The helper writes a 0600 file under state, with a keyed digest in the filename so rotation changes the mount, and prunes stale files after reconciliation. `down` removes those deliveries. `${SESSION_KEY}` is a generated **value** interpolated by Docker, visible in container metadata if used in `environment`. Use files for provided credentials. Generated `hex` or `base64` secrets (32 random bytes by default, optional `prefix` and `bytes`) persist in private `secrets/generated/` under `office.stateDir`. Back those up with state. Losing a database password or encryption key can make retained data unusable.

Every group supplies one immutable YAML source; `environment` is a public string map. Use distinct variables, service names and project-owned volume names across groups. Publish only on `127.0.0.1`. No relative build contexts, external includes or implicit `.env` files: the helper stages the YAML under state and uses `--env-file /dev/null`. `office.compose.override` is the last YAML file; restrict it to existing non-Executor services without volume declarations. The helper rejects Executor overrides to protect its literal image guard.

The only supported `build` is a YAML mapping with just `dockerfile_inline`: one literal `FROM registry/path@sha256:…` followed by optional single `LABEL key=value` lines. Require `pull_policy: build`, no service `image`, no override, and an admitted base. No remote contexts, shell commands, dynamic inputs or external stages. Use only trusted bases without build triggers. For an owner-installed image already in Docker, use a literal unqualified `name@sha256:<64 lowercase hex digits>` with `pull_policy: never`, no build and no project override. Office inspects that exact digest before hooks; a missing local image fails without pulling. Other services require an admitted literal image. The engine runs with `--no-build` unless an admitted inline build is selected.

After a successful `office compose up` (also run by `office up`), the
`office-<name>-compose.service` user unit resumes Compose at the next user
manager start. It waits for `docker info`, checks the machine claim and runs
the ordinary held startup with secret delivery and hooks. `office compose down`,
`office down` and withdrawal disable resume until the next successful `up`.

Ordinary `up` adds new groups, holds existing changed definitions and removes dropped groups. `--upgrade` stops changed services and inspects and archives **old** named volumes under `compose/backups/<id>/` before publishing `compose/applied.json` and running `up -d … --remove-orphans`. Backups need the applied image locally. A failure can leave stopped services; fix the cause and reconcile again. A receipt records selected bytes, not proof that a container started. `down` needs just the activated manifest, state and Docker, not the source tree. Volumes are retained. After Executor health succeeds the helper records `data/executor/highest-version`; it refuses to start an older version, including after a generation rollback.

## Apps and integrations

`office.executor.port`, `ownerStore` (default `secrets/executor-owner.enc.json`) and `catalogApps` replace `port`, `owner_store` and `catalog_apps`. A 0600 key in `data/executor/office-executor.env` stays on this machine. The workspace pointer `.office/executor/connection.json` contains only a local URL and key path. The OpenCode plugin watches both files.

Set `office.executor.catalogOnlyContext = true;` to list only catalog selections in session guidance when old app folders remain. This changes discovery in prompts only; it does not uninstall apps or change the app planner.

Use editable `executor-apps/<slug>/{package.json,index.ts,...}` under the workspace or contribute public `office.executor.apps.<slug> = { source = ./app; settings = { ... }; };`. Every regular file except `.git`, `node_modules` and the adoption marker is upload material; keep credentials entirely outside. `package.ts` receives contributed public settings, `office.ts` receives the configured OpenCode host and workspace, and `dependencies.apps` is pinned in the upload to the served release. `opencodeApp = true` selects the starter app; do not also supply a local `opencode` app. `apps adopt ID` copies a selected installed catalog app into an absent directory and marks its origin. Adopted source bytes are preserved.

`office apps plan` compares the server's installed source and typechecks changed apps locally. Supply **screened**, compatible dependencies under `office.executor.modules` (default `<workspace>/node_modules`), including the exact served `apps` version. No dependency installer runs. `office apps link` requires matching installed sources, reuses matching OpenCode accounts and requests other missing app-scoped connections. Open private links from `data/executor/connections/` only in the owner's browser; rerun `office apps link` to refresh expired links.

| Enable under `office` | Settings and delivery |
|---|---|
| `evals.web.enable` | Held [evals-web service](#evals-viewer) on loopback port 8789. API only until a viewer is installed. |
| `design.enable` | Doop + Postgres, generated keys, `port` 41441, `url`, `oauth`, `executorApp`, `opencodeMcp`. Direct route: `office secrets set design DOOP_AGENT_KEY`. |
| `chatgpt-apps.enable` | Held loopback bridge (`bridgePort` 41442), `connectors`, `showUnselectedConnectors`, `executorApp`, `opencodeMcp`. Run `office up` for the unit; `office check` probes authenticated routes. Requires Codex on the service PATH for discovery. Direct defaults to the opposite of `executorApp`, as for Doop. |
| `github.enable` | `actionlint`, `shellcheck`, `zizmor`, optional `act` (default on), `jira` mappings. Direct `opencodeMcp` defaults on: `office secrets set github GITHUB_TOKEN`. `readonly` requests read tools; choose token permissions independently. `executorApp` is separate. |
| `atlassian.enable` | OAuth `opencodeMcp`, `twg` CLI and extracted `skills` (formerly `enable_skills`), optional `jira = { site = ...; boards = [ 1 ]; };`. TWG uses the screened `@atlassian/twg-cli-linux-x64` archive in `nix/policy/packages.json`. Before installation its binary must match the same version’s publisher SHA-256 in `packages/atlassian/releases.json`. Override `office.tools.twg.package` for another reviewed build. |
| `datadog.enable` | Independent `pup` and OAuth `opencodeMcp`, `site` and optional `toolsets` list. |
| `aws.enable` | `aws`, optional `sam`, `cdk`, `emulator`. Floci `port` 4566, `uiPort` 4500, `storage`, `sourceReference` with the workspace module. Use an explicit endpoint; AWS is not redirected. `dockerSocket` defaults **off**. Turning it on gives Floci control of Docker, including spawned services whose upstream port bindings are not all configurable. |

`executorApp` requires `office.executor.enable`. Enable `office.opencode.enable` for OpenCode delivery. Native tool logins remain separate from OAuth MCP, Executor and Desktop. Plugins use the [shared applied generation](agents.md). The ChatGPT bridge starts inside its approved generation so a crash restart retains the approved port and settings.

## Evals viewer

To exercise the viewer without a service or subscription, see the
[offline review fixture](../../packages/evals/fixture/README.md).

`office.evals.web.enable` requires [office.evals.enable](agents.md#module-switches).
`office up` starts `evals-web`; `office status` shows pending changes. Review
all held changes before `office up --upgrade`. Keep this loopback service
private: reports may contain sensitive material. With defaults, try
`http://127.0.0.1:8789/api/health`. Set `port` (1–65535), `basePath`
(empty or a prefix like `/results` without trailing slash) and `webDir`
(an absolute directory, default `<office>/evals/web`) under `office.evals.web`.

Reads accept loopback Host names only by default. Set `office.evals.web.serveHost`
(or `OFFICE_EVALS_SERVE_HOST` for a manual preview) to one exact DNS hostname
without a port for read-only Serve access. Decision writes require local access.

Leave the directory absent for API-only operation. The UI returns 503 with
a build hint. If the directory exists, readiness and `office check` also
require the served index to match a nonempty `index.html`. An empty folder
fails startup. After three starts in 30 seconds, correct the cause and wait
for the limit to expire. Restart the user unit `office-<name>-evals-web.service`
after installing the first bundle.

### Viewer admission

The optional viewer is a manual Linux x86-64 build. **Blocked until admitted:**
the checkout needs the following [acquisition evidence](acquisition.md) under
`nix/policy/`. Never run the viewer build against an unreviewed policy tree.

- Rune `e323a403da718f63503731d787a38fae4de230af` from `anomalyco/rune`:
  approved ref reachability and independent age in `git.json` and
  `verified.json`. The Desktop pin lacks the required web features.
- Every registry archive in [Cargo.lock](../../packages/evals/web/Cargo.lock):
  verify sparse index checksums and publication times first, then obtain
  cold Socket Firewall receipts and commit the reviewed ledger.
  Use an isolated, screened sparse Cargo cache (`VIEWER_CARGO_HOME`).
- `wasm-bindgen` 0.2.129 Linux x86-64 musl release archive:
  record its URL, SHA-256 in hex, release and asset times in `releases.json`
  and `verified.json`. Set `WASM_BINDGEN_ARCHIVE` to the verified local tarball.
  Use an admitted Rust toolchain with the WASM target already installed.

The standalone viewer build checks a fixed 72 hours per third-party input.
It does not read the Office profile. Once admitted, set
`RUNE_SOURCE` to that checkout, and run `packages/evals/web/build.sh <office>/evals/web`
from the collection with Python 3.11+, Bash and GNU tools. The build stages
the pinned tree, checks receipts and archive hashes, builds locked and offline,
and publishes the viewer with Rune and font notices. No viewer inputs are
needed by the CLI or API.

## Acquisition and unverified checks

[Acquisition policy](acquisition.md) distinguishes signed substitutes, direct release hashes and ages, and Socket receipts (including CDK). Doop's remote build, implicit-registry images and Executor catalog/dependency deployment are blocked. The default provider declarations below are not admission records.

The native files are the source of the complete image digests and Git revision. Public release dates (UTC):

- [Executor](../../packages/executor/compose.yaml) `2.0.0-beta.90`: [2026-12-13](https://github.com/usefulsoftwareco/executor/releases/tag/executor%402.0.0-beta.90).
- [Doop](../../packages/design/compose.yaml) [v0.15.0](https://github.com/kgoedecke/doop/releases/tag/v0.15.0): 2026-11-16; Postgres `16-alpine` digest's amd64 image `16.16-alpine3.24` built 2026-11-12; [index publicly recorded by 2026-11-15](https://github.com/docker-library/repo-info/blob/9624f0796c45a8bd21d31073fe5778ff51373338/repos/postgres/remote/16-alpine.md).
- [Floci](../../packages/aws/compose.yaml) `2.5.0` 2026-11-15, `floci-ui` `0.7.0` 2026-10-15 (Docker Hub tag timestamps); `alpine/socat:1.8.1.3` digest's amd64 build 2026-11-14. Exact historical publication timestamps for the Postgres and socat indexes remain unverified; do not use build dates as release-age proof.

### Offline engine verification

Use the [isolated harness](README.md#integration-harness) with
`nix/tests/run.sh services-engine-guest`. The outer builder stages a full OCI
archive from the public GHCR repository, checking the registry, exact Compose
reference and 72-hour floor with a **simulated first-seen fixture** before the anonymous download. The
[fixture record](../../nix/tests/fixtures/engine-image.json) pins the index,
amd64 descriptor and a declared release time. Every manifest, config
and layer is checked by SHA-256. The declared time does not prove the age of the index or layers. Hashes establish
identity, not a malware verdict.

The guest has no external NIC or host socket. It boots from a temporary mount
so runc can pivot into the container, with subordinate IDs, a writable ext4
home, a guest user manager, RootlessKit, slirp4netns and Docker's containerd
image store. The scenario refuses a non-rootless or occupied daemon. It
loads the archive, starts the real Executor service, changes a Compose label
on the same image, and exercises hold, upgrade, archive and restore, version
and health guards, source-less shutdown and retained volumes. Restore copies
each tar into a new volume on a stopped disposable container, and compares
separate proof bytes for data and traces. This tests the backup format; it
does not verify database recovery, schema migration or application accounts.
The separate `services-compose` scenario still uses a Docker recorder and
loopback HTTP fixtures.

In TCG, the first cold startup exceeded the ordinary Office probe budget.
The guest adds a prerequisite in the test hook: Docker must report the image's
own health check healthy within four minutes **before** the normal hook runs.
Office still probes the published endpoint; cutting the container's network
must make `compose check` fail. This does not establish that the normal
startup timeout suffices for a cold host.

### Not verified here

- On an isolated configured host: `office compose up && office compose check`; verify Doop via `curl -fsS http://127.0.0.1:41441/ >/dev/null`, Floci via `AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test aws --region us-east-1 --endpoint-url http://127.0.0.1:4566 s3 ls`. Socket-dependent resource spawning and Doop/Floci backup restore need separate engine tests.
- Real Executor onboarding, catalog, local and contributed apps: run the startup commands above with disposable accounts and screened dependencies. Verify account consent in the dashboard; run `office apps plan` again and expect no changes.
- Real systemd bridge ownership and connector access: `codex login`, `office up --upgrade`, `office check`, then `tools["chatgpt-apps"].list_connectors({})` in OpenCode. Real OAuth, Desktop, `twg login`, `pup auth login`, `gh auth status` and remote API access need owner verification. In OpenCode use `/mcps` to connect the OAuth servers.

A Compose group can set `hook = ./compose.ts;` to a trusted, self-contained Bun module. Its default export takes a phase (`before` prior to stopping or starting, `after` following up, `check` for running services, `removed` when the group leaves the selected project) and `HookContext` from `nix/helper/commands/compose.ts`. This exposes public group configuration, runtime directories and an atomic writer. Hook-managed services reject overrides. The receipt records the hook store path: retain the applied Home Manager generation through reconciliation. Shutdown does not load hooks. See `nix/modules/executor/compose.ts` for version, readiness and connection publication.
