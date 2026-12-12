# secret-scanning

Gives agents [gitleaks](https://github.com/gitleaks/gitleaks) wherever they work, and with the [`commit-hooks`](../commit-hooks/README.md) package, a hook that blocks commits that contain secrets.

In `office.ts`, add `import { CommitHooks } from "@office/core/commit-hooks"` and `import { SecretScanning } from "@office/core/secret-scanning"` at module scope. Inside the generator after `Standard`, add or edit these calls:

```ts
yield* CommitHooks();
yield* SecretScanning();
```

`office init` selects both. It has no settings.

## What it does

- **Requires gitleaks** 8.30.1 or newer as a shared tool, which `office up` installs and `office bump` moves. It is on PATH in the office, in working repositories and in temporary folders, so an agent can run `gitleaks git` or `gitleaks dir` anywhere; `--redact` keeps a finding's secret out of the output.
- **With `commit-hooks` selected, seeds `.pre-commit-config.yaml`** in the office, written only when the file is missing (see "Seeds" in the office README):

  ```yaml
  repos:
    - repo: https://github.com/gitleaks/gitleaks
      rev: 83d9cd684c87d95d656c1458ef04895a7f1cbd8e # v8.30.1
      hooks:
        - id: gitleaks-system
          pass_filenames: false
  ```

  `gitleaks-system` runs `gitleaks git --pre-commit --redact --staged --verbose` with the gitleaks on PATH, the package's, so one version serves agents and the hook. It scans what is staged, so it takes no file names: upstream's hook leaves `pass_filenames` on, which gitleaks refuses, so keep `pass_filenames: false`. An office that already has `.pre-commit-config.yaml` keeps its own; add the hook above to it to scan commits.

## Limits

- The hook needs gitleaks on PATH when you commit, which the office's environment (`~/.local/share/office/env.sh`) gives. Without it, the hook fails with gitleaks not found and blocks the commit.
- `secret-scanning` alone installs no hook and seeds no config: you get gitleaks only.
