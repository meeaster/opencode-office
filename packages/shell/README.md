# Interactive Zsh

Install Zsh first. Select `Shell` in `office.ts` as shown below. Run `office setup` from Zsh and accept the startup edit, then open another terminal. Setup respects `$ZDOTDIR`, keeps your login shell and existing settings, and prints the line to add if you decline. If you already use another Oh My Zsh loader, remove that loader before enabling this one.

For an office that already manages the machine, `office sync` and `office up` install the files. Add this to `.zshrc`, replacing the example path with your office's absolute path, in place of separate mise activation (mise captures its executable at activation time):

```zsh
[ -r '/path/to/office/.office/packages/shell/init.zsh' ] && source '/path/to/office/.office/packages/shell/init.zsh'
```

The script activates mise if necessary and reapplies the office environment after directory changes. On WSL it selects `wslview` as the browser when available. It never installs software on shell startup.

## Customize

These are the defaults:

In `office.ts`, add `import { Shell } from "@office/core/shell"` at module scope. Inside the generator after `Standard`, add or edit this call:

```ts
yield* Shell({
  theme: "powerlevel10k",
  plugins: ["git", "zsh-autosuggestions", "zsh-bat", "fast-syntax-highlighting"],
});
```

Set `theme: "disabled"` for no bundled prompt. Choose any subset of those plugins in load order, including `[]`. Only `zsh-bat` requires bat. Run `office sync` and `office up` after changes and open a fresh terminal.

Edit `shell/p10k.zsh` or run `p10k configure` to change the prompt. Decline the wizard’s offer to edit `.zshrc`: the package already loads both the instant prompt and your config. Add functions and aliases to `shell/interactive.zsh`. Both are seeds: sync preserves edits and deletions. Commit your preferences with the office.

## Releases

`pins.ts` lists commits and archive SHA-256 digests. Update them together. The installer checks each download, including the gitstatusd build selected by Powerlevel10k for this platform. It verifies and makes a release read-only before switching `~/.local/share/office/shell/current`. A changed pin set changes the readiness filename; the next sync and `office up` install it. `mise run shell:install` explicitly selects the configured release, offline if already cached. Earlier releases stay in `releases/`.

To opt out, remove the startup line and package entry, sync, and restore the ordinary mise and Office environment lines with `office setup`. Your personal files and cached releases stay on disk.
