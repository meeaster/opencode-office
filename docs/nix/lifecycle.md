# Services and scheduled jobs

Use this with the [Home Manager template](README.md) on a Linux user account with
`systemctl --user`, a running user manager and `nix-store` on PATH. Under WSL
enable systemd first. To run while logged out the account needs lingering.
Keep the workspace separate from the configuration project. The examples use
the template's `dev` account and default XDG directories.

Add this to the `office.nix` module body, alongside `office.name`:

```nix
office.secrets.server.path = "/home/dev/.local/state/server.password";
office.opencode = {
  enable = true;
  server = {
    enable = true;
    passwordSecret = "server";
    port = 4096;
    afterUpgrade = "hold";
  };
};
office.cron.git = { name = "Office"; email = "jobs@example.invalid"; };
office.jobs.daily = {
  schedule = "*-*-* 07:00:00 UTC";
  command = ''date -u >> daily.log'';
};
```

For a disposable account only, provision a fresh credential outside the flake.
Switch using the [start instructions](README.md), then start from a terminal
outside the server:

```sh
mkdir -p "$HOME/office" "$HOME/.local/state"
(umask 077; set -C; cat /proc/sys/kernel/random/uuid > "$HOME/.local/state/server.password")
# Switch the Home Manager generation here.
office up
office status
office check
~/.nix-profile/libexec/office-run-job daily
```

## Service ownership

Office runs `opencode serve --service` in the foreground on the configured host
and port. By default it atomically updates `service.json` (0600) under
`${office.stateDir}/opencode-config` with the runtime password, address and
discovery enabled. Other settings survive; turn off remote access before starting.

With `office.opencode.projectConfig = true`, the launcher leaves the global
`~/.config/opencode/service.json` (under XDG config) untouched. Before startup,
provide a regular file owned by the server user with mode 0400 or 0600, remote
access off, discovery enabled and the same password as `server.passwordSecret`.
Keep both credentials in sync when rotating them. The launcher refuses to start
if the global file is missing or the credential differs.

OpenCode registers the listener and credential under XDG state. Protect both
directories.
Use one server per XDG profile and manage it through Office and systemd. Avoid
`opencode service start/restart` and launching the TUI during downtime: upstream
clients can start a separate service. Plain `opencode run` discovers a running
service in the same profile. After a restart, check interrupted tools for partial
effects and check resumed subagents before sending more work.

| Previous setting or command | Nix edition |
| --- | --- |
| `Systemd()`, package `userUnits.add` | Define `office.services.<id>.unit` as a string pointing to a complete store unit, e.g. `"${pkgs.writeText "demo.service" text}"`. Include `[Install]` with `WantedBy=default.target`, a long-running main PID and a store `ExecStart`. Reserve `job-*` for timers. |
| `opencode.server.url`, `listen_host`, upgrade policy | `office.opencode.server.port`, `hostname` (default `127.0.0.1`), `afterUpgrade` (`hold` or `restart`). The probe always uses loopback. The server registers with the declared private password. Use `environment` for public settings only. |
| `sync`, `opencode upgrade` | Select reviewed package/lock changes and switch. `office status` compares activated **desired**, **approved**, manager invocation (`units`) and OpenCode's response (`running`). Source edits are not visible until activation. There is no native self-updater. |
| `up`, `up --upgrade` | `office up` approves the first definition and starts approved services; `office up --upgrade` also adopts changed definitions. `afterUpgrade = "restart"` does this for an already-running changed service during activation. `office up --upgrade --detach` schedules that upgrade outside the calling service. |
| `check` | `office check` compares recorded units with systemd, checks timers and probes desired OpenCode. `office check --wait [--timeout SECONDS]` checks only the authenticated server, including loaded skills, plugins and MCP. |
| `down`, `sync --release-machine` | `office down` stops schedules and removes approved services and roots. `office release` does that and drops the matching machine claim. Neither evaluates the owner project. Switch to an empty profile to withdraw Home Manager files, including inactive timer definitions. |
| `Cron()`, `cron list`, `applied cron run ID` | Define `office.jobs.<id>`, read `.jobs` in `~/.local/share/office/current.json`, inspect `systemctl --user list-timers`, or use `~/.nix-profile/libexec/office-run-job ID`. |

For the former `env_commands`, set e.g.
`office.opencode.server.envCommands.RUNTIME_USER = "id -un";`.
Command **source** is public; the server runs it in the workspace at launch
with stderr withheld. A failed command leaves the variable unset. To load a
declared private file use `office.opencode.server.secretEnv.PROVIDER_TOKEN =
"provider";` with a corresponding `office.secrets.provider.path`. Use distinct
non-reserved names. Neither kind of value goes into the generated unit file.
These are environment variables, visible to the server and its children.

A generation carries the desired unit as data. Only the helper publishes the
approved copy under `~/.config/systemd/user/`. It roots the store unit and
transitive dependencies under `<stateDir>/approved/` and records them in
`receipt.json`. Crashing or reloading the manager continues to use that copy.
The server pins its executable and launch script. By default, startup publishes
the configuration and a held server keeps its approved readiness checks.
With `projectConfig = true`, activation publishes the watched configuration.
Readiness and status use the activated generation’s plugins, skills, MCP servers
and timeout, including after rollback. The receipt keeps the launch settings.
Changing modes requires a restart. For a held server, run `office down` before
switching and `office up` afterwards. A hold leaves external credentials,
workspace, mutable plugin data and profile tools live. To rotate the password
at an unchanged path, stop, rotate and start.

A verified receipt identifies a specific PID and invocation. A crash changes
the invocation: run `office up` to verify again. OpenCode must report that PID,
the expected version and loaded configuration and contributions. Default
readiness budget is 30 seconds (`server.readinessTimeout`). On failure inspect
`systemctl --user status office-personal-opencode.service` and `office status`.
An approved definition may lack verification. Correct the problem or roll back
by activating a known good generation and running `office up --upgrade`.
Activation under `restart` also applies on rollback. This does not restore data.

`up` refuses alien unit files, pending reloads, drop-ins, a restart from the
service itself and unrecognized listeners. It can stop a standalone IPv4
OpenCode listener on the same port only when its executable matches the
selected binary, its socket owner and authenticated API PID agree, and it is
outside another service. Readiness also requires a local IPv4 socket
owner matching the selected executable; use a directly executable OpenCode
binary, not a wrapper, as `office.opencode.package`. Stop any other supervisor explicitly first.

Use `office up --upgrade --detach` inside a managed service to upgrade the
calling service too. It checks the machine claim and service ownership, then
starts a transient `systemd-run --user --collect` unit outside the caller's
cgroup. Only one detached upgrade can run per office. The worker waits two
seconds, then runs the full `up --upgrade`, including lifecycle providers
such as Compose and Windows and first approvals for new services. It uses
the caller's PATH, manifest selection and Docker host and context.

The scheduling message confirms the worker started. Follow the unit with
`journalctl --user -u UNIT -f` and verify the outcome with `office status`.
`--detach` must follow `--upgrade`; the worker refuses recursive detachment.

## Contributing to the lifecycle

Use `office.services.<id>.unit` for a long-running service, as Desktop and the
ChatGPT bridge do. Its approved store file roots the transitive closure.
By default the approved OpenCode configuration links the public plugin plan,
keeping its bundles and assets available for restart after the Home Manager
generation expires. If a held unit predates this link, keep its generation
until you approve the new unit with `office up --upgrade` from outside the
server. With `projectConfig = true`, Home Manager generations root the plans
and the unit stays independent of plugin changes. In both modes, keep private
`applied/` directories while a service needs them.

For an external supervisor, `office.lifecycle.<id>` is an executable store
path string. It receives `up` (optionally `--upgrade`), `status`, `check`,
`down`, or `withdraw` when removed. See the [Compose provider](../../nix/modules/compose/default.nix).
Start uses the selected manifest before host units start. Shutdown follows host
units. The old manifest is available through `OFFICE_MANIFEST` on withdrawal.
Use the normal current manifest when that variable is unset. Stop from receipts
without opening the source checkout. Standard output from `status` appears in
`.providers.<id>` as a JSON object if the provider prints one, otherwise as text.
Exit nonzero on failure and explain it on stderr.
`office release` runs shutdown and clears delivered secret files before removing the matching claim.
Restart activation follows plugin, seed, skill, shell and Home Manager file-change steps. A failed readiness check leaves the new unit unverified and retains the previous GC root until successful verification by `office up` or shutdown.

## Jobs

Home Manager owns the persistent timer and oneshot. An activation can switch
the schedule of an already started office. `office up` enables scheduling after
service checks. Unlike the legacy timers, enabled jobs also need the Office machine claim. `office down` clears the scheduling marker. Persistent timers
can catch up for missed time. The oneshot refuses direct starts, including
a duplicate start during a Home Manager switch. Use `~/.nix-profile/libexec/office-run-job ID` for
manual runs independent of the schedule.

`command` is Bash source, stored publicly. Both triggers use the active
generation's PATH, `OFFICE_STATE`, `OFFICE_CRON_COMMAND`, optional Git author
and committer identity, and the workspace as working directory. For a mutable
script use e.g. `command = "exec bash scripts/daily.sh";`. Return codes pass
through on manual runs. Override defaults with `enable = false` or `schedule`
(systemd `OnCalendar`, not a crontab expression). Remove overrides with the
defining module. An old service referencing a withdrawn or changed program
fails rather than running it.

## Verification

Run `NIX_OFFICE_STORE=nix-office-test nix/tests/run.sh lifecycle-jobs lifecycle-manager`.
The second scenario boots an offline Linux guest using QEMU with
[automatic KVM detection](README.md#integration-harness) or `--tcg` for software
emulation. Guest root initializes its own cgroups and
drops privileges. A real `systemd --user` runs as `dev`. The guest sees the
fixture store read-only underneath a disposable memory overlay. No KVM,
host manager, host cgroups or extra container capabilities are needed.

Run `nix/tests/run.sh lifecycle-reboot` for the two-boot check. A disposable
ext4 home retains the enabled units, approval and persistent timer stamp.
QEMU starts at 09:00 and again at 15:00 UTC on the same simulated day.
The second user manager starts approved A with B pending and catches up
one missed noon job. Restarting the timer does not fire it again, and
disabling the job removes the schedule. These are two kernel boots with
manually started user managers, not a logind login or lingering test.

The [Desktop cron page](windows.md#built-in-read-only-apis) displays UTC
minutes computed by systemd from each native calendar expression. It groups
firings in the same minute and refuses schedules requiring more than 8192
iterations to cover the day. The source is the approved Desktop generation,
not a pending plan; no legacy package-default comparison is available.

## Not verified here

- WSL login, reboot and lingering: in a disposable WSL account run `office up`,
  restart the distribution, then run `office status`, `office check` and
  `systemctl --user list-timers`.
- A version-to-version OpenCode binary update: change `office.opencode.package`
  to a second reviewed release. From the consumer checkout run
  `home-manager switch --flake .#personal --no-update-lock-file`, then
  `office status; office up --upgrade && office status && office check`.
  The guest switches real server definitions and loaded skills on one pinned binary.
- Real journal activity on the Windows cron page, native service registration and mutable
  upstream update timer are not provided by these modules.
