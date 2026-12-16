# Applied package commands

A service or timer can run a package command against the last completed sync:

```sh
office --office "$root" applied command desktop serve
office --office "$root" applied command opencode upgrade
```

Office verifies the installation, replays the selected package definitions and checks the delivered packages before dispatching the command. It does not evaluate the current office.ts. Names, aliases, arguments and output work as for ordinary package commands.

Only this route gives the matched command an `applied` input. `yield* applied.installedSfw()` returns the managed Socket Firewall executable only when enabled, present and verified.

`yield* applied.use(capability, arg)` runs something another package does for applied commands. The provider defines its public handle with `Applied.define<Arg, Out>({ id })` from `@office/core/sdk`, its id starting with the provider's name as a registry's does, and exports it from its handles: the handle is frozen and holds only the id, so a package that imports it can neither call nor replace the implementation. The provider lists the implementation in its definition's `applied` as `Applied.provide(handle, (inputs, arg) => …)`, which office captures when it loads the definition. Office finds the selected package that lists that id and runs that package's own implementation, never anything the caller passes, with the provider's inputs (`office`, `entries`, `settings`, `machineData`, `machine`) and `caller`, the package whose command it dispatched. The command can't name another caller, and never sees the provider's machine folder. `arg` comes from the caller's code; the provider checks it. Without a selected provider, `use` fails naming the capability.

## A running user unit

The `systemd` package provides `runningUnit` from `@office/core/systemd/handles`. `yield* applied.use(runningUnit, id)` looks up the user unit `id` that the command's own package declares; it can't reach another package's. A stopped unit returns `undefined`. A running unit returns a handle with its PID, even if systemd restarted it after a crash. To leave that process running after an upgrade, do not call `applyUpgrade`. Capture the running handle **before** updating the executable so Office can distinguish the upgrade from changes already pending.

`yield* unit.applyUpgrade()` applies the updated unit definition and restart inputs, try-restarts just that invocation, and returns `{ pid }` once the replacement passes readiness. It refuses if the invocation was unverified or changes were already pending when the handle was taken, or if the invocation has since changed. A restart from within the unit's own cgroup also refuses; run from an outside terminal. If the replacement fails readiness, its receipt stays unverified.

The OpenCode package uses this route for `office opencode upgrade` and, when a server is configured, its daily timer. It leaves a stopped or unconfigured server and its executable alone. Without a configured server, run `opencode upgrade` by hand. A screened update follows the synced `server.after_upgrade`: `"hold"` (default) leaves activation pending for `office up --upgrade` from an outside terminal; `"restart"` restarts and verifies just the running server.
