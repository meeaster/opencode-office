# Systemd

`Standard()` includes Systemd. In a custom selection, add `Systemd()`. Register package-owned user units with `systemd.userUnits.add`. A unit can ship its file or render it using FileSystem, registry entries and `facts`. Its private machine directory is `facts.machineData`; `facts.launch(script)` tracks the verified host environment as a restart input.

Machine consent is required for `office up` to install package units. Releasing consent removes recorded units. An applied package command can get its running unit’s PID even after a systemd restart. To restart after upgrading, take the handle while the unit is verified and current, then call `applyUpgrade()` to apply the new definition and restart inputs. See [Host services](../../README.md#host-services) for declarations, ownership and readiness, and [Applied package commands](../../docs/applied-commands.md) for package-scoped upgrades.
