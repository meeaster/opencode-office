# Systemd

`Standard()` includes Systemd. In a custom selection, add `Systemd()`; `Cron()` requires it. The package owns the office's native systemd user units and timers:

- **Units.** Packages register their own with `systemd.userUnits.add` in `setup`. A unit ships its file or renders it using FileSystem, registry entries and `facts`; `facts.launch(script)` tracks the verified host environment as a restart input. A unit that needs its package's machine folder captures `ctx.machineData` in `setup`. An office with a user unit needs machine consent, which `office up` checks before it starts any service.
- **Timers.** Packages add one resolver each with `systemd.timers.add(ctx, ({ office, entries }) => timers)`, which the package calls once every package is gathered; the `cron` package adds its jobs this way. Timers alone need no machine consent.
- **Running units.** An applied package command reaches its own running unit with `applied.use(runningUnit, id)`, which gives its PID even after a systemd restart. To restart after upgrading, take the handle while the unit is verified and current, then call `applyUpgrade()`.

`office up` runs this package's `up` before the packages that use it: it installs, holds, upgrades and removes units, then makes every package's timers match its resolver. `office check` reports each unit, and each timer that is missing, inactive, on another schedule or no longer wanted, on `package systemd:` lines. `office down` removes every unit and timer it recorded, each on its own, so one it can't remove doesn't keep the others; that one keeps its record and `down` fails naming it. Its records are in its machine data, `<state>/data/systemd/`: a receipt per unit in `units/`, and `timers.json`. `office sync --release-machine` refuses while this package's down hook is pending, so run `office down` first.

The package runs `systemctl --user` through `UserSystemd` (`user-systemd.ts`), the one place that does; its tests provide the in-memory manager in `test/user-systemd.fixture.ts`.

See [Host services](../../README.md#host-services) for declarations, ownership, readiness and timers, and [Applied package commands](../../docs/applied-commands.md) for package-scoped upgrades.
