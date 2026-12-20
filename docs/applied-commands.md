# Run commands from the active generation

The `office` helper reads `~/.local/share/office/current.json`. Editing a
checkout leaves this manifest unchanged. `OFFICE_MANIFEST` selects another
trusted record and can authorize its programs; use it only with reviewed inputs.

## Schedule a job

Declare a systemd calendar and command in a Home Manager module:

```nix
office.jobs.daily = {
  schedule = "*-*-* 07:00:00 UTC";
  command = ''date -u >> daily.log'';
};
```

After admission and activation, inspect the installed job and timer:

```sh
jq -r '.jobs | keys[]' ~/.local/share/office/current.json
systemctl --user list-timers
~/.nix-profile/libexec/office-run-job daily
```

The last command runs the job immediately. Check its effects before repeating.
Use the manifest's `tools.<id>.bins.<bin>` for an exact applied executable.
Home Manager installs timers and oneshots; Office keeps held services on their
approved definitions. See [jobs and readiness](nix/lifecycle.md).

## Replace a legacy dispatcher call

Use `office-desktop serve` for Office Desktop, `office update --check` to
inspect releases and `office update` for the verified transaction. Check
`office status` before adopting a held service with `office up --upgrade`
from an independent terminal. The [command map](nix/README.md#command-map)
lists replacements for the old `applied command` interface.
