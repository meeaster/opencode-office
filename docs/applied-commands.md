# Applied package commands

A service or timer can run a package command against the last completed sync:

```sh
office --office "$root" applied command desktop serve
```

Office verifies the installation, replays the selected package definitions and checks the delivered packages before dispatching the command. It does not evaluate the current office.ts. Names, aliases, arguments and output work as for ordinary package commands.

Only this route gives the matched command an `applied` input. `yield* applied.installedSfw()` returns the managed Socket Firewall executable only when enabled, present and verified. `yield* applied.runningUnit(id)` looks up the command owner's declared user unit. A stopped unit returns `undefined`. A running unit returns a handle with its PID, even if systemd restarted it after a crash. To leave that process running after an upgrade, do not call `applyUpgrade`. Capture the running handle **before** updating the executable so Office can distinguish the upgrade from changes already pending.

`yield* unit.applyUpgrade()` applies the updated unit definition and restart inputs, try-restarts just that invocation, and returns `{ pid }` once the replacement passes readiness. It refuses if the invocation was unverified or changes were already pending when the handle was taken, or if the invocation has since changed. A restart from within the unit's own cgroup also refuses; run from an outside terminal. If the replacement fails readiness, its receipt stays unverified.
