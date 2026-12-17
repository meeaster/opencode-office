---
name: office
description: Set up a Nix office, change office.nix, update flake inputs, activate or roll back a profile, or diagnose a held service.
---

# Manage an office

Find the configuration flake and confirm the selected Home Manager profile. The mutable workspace may be elsewhere. Review flake.nix, flake.lock and imported modules before evaluation; Nix can fetch and execute code. Keep private data out of the whole flake source.

1. For a new project use the reviewed collection's flake template. Otherwise inspect the profile's modules and edit the owning source. Update a selected input with `nix flake update <input>`; review the lock, source, age and screening before adoption.
2. Track new sources. Run `nix flake check --no-update-lock-file` and `nix build --no-update-lock-file .#homeConfigurations.<profile>.activationPackage`. Inspect the generation before switching.
3. Apply with `home-manager switch --flake .#<profile> --no-update-lock-file`. Compare `office status` with the intended configuration. Held services can still be on their approved version. Upgrade from outside the target server only when requested. Run `office check` and exercise the changed runtime.
4. To roll back, inspect `home-manager generations` and run the chosen generation's activate script. Recheck approved services separately. Mutable data, private overlays and remote systems need their own recovery.
