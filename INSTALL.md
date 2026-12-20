# Install Office

Use a dedicated x86-64 Linux account with systemd, including WSL2 with systemd
enabled. Keep three directories separate: the reviewed Office collection,
your configuration Git repository and your writable workspace.

## 1. Establish a trusted controller

Review the collection, lock, build scripts, source policy and cache keys
before running Nix. Even evaluation can fetch inputs. Keep private files out
of the source tree.

**New machine:** follow the [bootstrap prerequisites and review procedure](docs/nix/bootstrap.md).
From the clean collection checkout, supply the independently approved Git
revision and SHA-256 of its Git tar archive:

```bash
read -r -p 'Approved REV:SHA256: ' review
nix/bootstrap/install plan "$review"
# After the administrator reviews the plan:
nix/bootstrap/install apply "$review"
nix/bootstrap/install verify "$review"
```

This installs multi-user Nix and builds an inactive seed. Use the guide's
subshell to select the seed helper and manifest. Keep the pin for withdrawal.

**Existing Nix installation:** use an independently trusted Office helper and
manifest. Import `office.homeModules.default` into an existing Home Manager
configuration to preserve unrelated settings. A candidate cannot approve itself.

## 2. Build the empty profile

Follow [Start with no agents](docs/nix/README.md#start-with-no-agents) to
initialize the template, set account and workspace paths, review and commit
the lock, and authorize the exact collection input. For a local checkout,
review its URL and revision in both controller and consumer policy.

From the configuration repository with the trusted helper selected:

```sh
set -eu
office policy admit .#personal --json > ../admission.json
nix build --offline --no-update-lock-file .#homeConfigurations.personal.activationPackage
expected=$(jq -er '.paths[] | select(.path=="profile personal") | .evidence.outPath' ../admission.json)
test "$(realpath result)" = "$expected"
```

Stop on refusal or mismatch. Inspect `result/home-files` and the generated
manifest. Third-party inputs normally require 72 hours of independent age
evidence. A content hash alone cannot satisfy [admission](docs/nix/acquisition.md).

## 3. Activate and verify

On a clean account, after approval, run `./result/activate` as the account
owner. Leave the seed subshell and use the activated profile's `office status`
and `office check`. An existing deployment needs a separate
[cutover and restore plan](docs/nix/bootstrap.md#consumer-cutover-and-restore).

Add modules incrementally. For upstream tools, follow the
[first-lock procedure](docs/nix/updates.md#first-lock-or-changed-selection)
before repeating admission. Provision runtime credentials separately. Use
`office up` for approved services and `office check --wait` for a managed OpenCode
server. Review [service holds](docs/nix/lifecycle.md) before any upgrade.
