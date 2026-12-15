# Installing `office` and setting up an office

This runbook is for an AI agent installing `office` for a person, and readable by that person. It gets you from nothing to a running office that is committed and checked. Read all of it before you run anything. For background, see [README.md](README.md). This file is the procedure.

An **office** is a git repository for a person's work: instructions, skills, packages and the working repositories they edit. The starter selects no packages. An AI office can run OpenCode on the host and select Executor for service accounts and schedules.

## 1. Ask first, in one message

Ask the user every question below, together, before you run any command other than the read-only checks in step 2. Offer the default where there is one, and wait for answers. The answers are the user's decisions. If an answer is missing or unclear, ask again. Never fill one in yourself.

1. **Office name**: lowercase letters, digits and dashes, such as `home` or `acme`. It names the office's Docker containers and the state folder.
2. **Folder**: where the office repository goes. It must not exist yet, or must be empty. Default: `~/office`.
3. **OpenCode server**: if the user wants a managed server, the OpenCode package runs it as a systemd user service (Linux with systemd) at a loopback URL; the default is `http://127.0.0.1:49374`, OpenCode's background service port. Ask for the URL, or whether the office should have no OpenCode server.
4. **Working repositories**: the Git repositories the user works in from this office, each with a folder name, one line on what it holds and, when it has one, its clone URL, such as `notes`: "reading and research notes". None is fine. A repository without a URL is listed for sessions; the user creates or moves its checkout into `repos/<name>/` themselves.
5. **Executor owner email** (only with `Office.Executor()` selected): a real address in the form `user@domain.tld`. It becomes the login of the office's Executor account. `office setup` generates the password and stores it encrypted. You never see it.
6. **Commit identity**: the name and email the office commits as. Offer the output of `git config --global user.name` and `git config --global user.email` if they are set.
7. **May `office` install its tools on this machine?** That means mise and Socket Firewall, then pnpm, SOPS, age and gh through mise, installed into the user's home folder (`~/.local/share/office/host-tools` and mise's own folder), with no sudo and no shell profile changes. `office install` asks this first, when it fetches mise and Socket Firewall. It also covers creating an age key at `~/.config/sops/age/keys.txt` (or reusing the one already there), which encrypts the office's secrets. If the user says no, `office install` stops, since it runs pnpm only behind the Socket Firewall it installs itself, unless mise and sfw are already in `~/.local/share/office/host-tools`; they then install SOPS and age themselves. Also ask whether the office may link its tools into mise's global configuration (`--manage-machine`).
8. **Private GitHub repositories**: will the office clone private repositories, or push to GitHub? If yes, the user logs in to GitHub themselves later (see step 4).

## 2. Boundaries

**Never, whatever the user says:**
- Display, copy, log or store the Executor owner's password or any other credential. Don't run `office executor credentials`. That is for the user, in their own terminal.
- Run `sudo`, or install system packages.
- Run `gh auth login`, `claude auth login`, `/connect` or any other provider or account login for the user.

**Only with the user's yes:**
- Edit a shell startup file (`~/.bashrc`, `~/.zshrc`, `~/.profile`). Prefer to tell the user the line to add. For the optional [shell package](packages/shell/README.md), use the guarded Zsh source line from setup.
- Change global git configuration (`git config --global`).
- Choose any value from step 1 for them, including example or placeholder emails.

**Stop and report instead of working around it.** When an `office` command fails, or says something you think is wrong, show the user its exact output and stop. Don't patch around it by hand. That means no `docker rm`, no `docker` commands against the office's containers, no edits under `~/.local/share/office/`, `~/.cache/office/` or `.office/`, no installing Python or other tools yourself, and no reading office's source to find a workaround. The known problems listed in step 5 are the only exceptions, and that step says what to do for each.

Read-only checks are always fine: `docker info`, `git --version`, `command -v`, `ls`, `cat` on the office's files.

## 3. Install

Check the prerequisites. If one is missing, the user installs it, because it needs sudo. Everything else, mise, Socket Firewall and pnpm included, `office` fetches itself:

```sh
git --version
# Only for offices selecting Executor or another Compose service:
docker info >/dev/null && docker compose version && docker buildx version
command -v python3   # needed for the gitleaks commit hook (the commit-hooks package's pre-commit); see step 5 if missing
uname -sm            # releases are Linux x86_64 only
```

Install `office` (to `~/.local/bin/office`, verified against the release's checksums). It installs the newest release, whatever its age (`office update` applies a minimum age to later updates), and prints which:

```sh
curl -fsSL https://raw.githubusercontent.com/meeaster/opencode-office/main/install.sh | sh
```

If the script says `~/.local/bin` isn't on PATH, call `~/.local/bin/office` by its full path for the rest of this runbook. Then pass the PATH line the script printed on to the user, so they can add it themselves.

## 4. Create and set up the office

Use the user's answers wherever `<...>` appears.

```sh
office init <folder> --name <name>
cd <folder>
```

**Review the project before authorizing code execution.** Check the collection URL and ref in `package.json`, the dependency policy in `pnpm-workspace.yaml`, and the `pnpm` line in `machine.mise.toml`, which chooses the version `office install` runs. The ref must contain the typed distribution. Arrange access to any private Git collection before installation.

Leave `Effect.void` for an empty office. To select packages, replace it with `Effect.gen(function* () { ... })` as in the [configuration example](README.md#configure-an-office):
- Set `git.name` and `git.email` on the identity passed to `Office.define`. Include `credentials: "gh"` in `git` for private GitHub repositories.
- For working repositories, import `Repos` from `@office/core/repos` and add `yield* Repos({ entries: [...] })` to the generator with its prerequisites. Give each entry a name, description and, when available, URL.
- For an AI office, add `yield* Office.Standard()`. To configure a server, pass `{ opencode: { server: { url: "http://127.0.0.1:49374" } } }` to that call. Yield `Office.Executor()` separately if requested. For a managed server follow [OpenCode on the host](README.md#opencode-on-the-host).

Resolve the new project and inspect the generated lock before running the project. `office install` fetches verified mise and Socket Firewall into `~/.local/share/office/host-tools` when they are missing (leave out `--install-deps` if the user refused tool installs, question 7; it then stops and names what's missing), then has mise install pnpm behind Socket Firewall, at the version `machine.mise.toml` names:

```sh
office install --resolve --install-deps --office .
git status --short
# Review pnpm-lock.yaml against the requested sources.
office typecheck
office pin
```

**Run setup once, unattended**, from the office folder:

```sh
# Omit the email variable if Executor is not selected.
EXECUTOR_OWNER_EMAIL='<owner email>' office setup --install-deps --generate-age-key
```

- Add `--manage-machine` if the user agreed to it.
- If the user refused tool installs (question 7), leave out `--install-deps`. If they refused an age key, leave out `--generate-age-key`. Setup then stops and names what's missing. Pass that on to the user.
- Setup takes several minutes the first time, because it installs tools and starts services. It needs no other input. It stores the owner password encrypted and never displays it.
- With `credentials: gh`, setup stops and prints a `gh auth login ...` command. Give that exact command to the user, wait until they say they've logged in, then run the same `office setup` command again. Setup picks up where it stopped.
- If setup stops for any other reason, follow step 2: show the output, and rerun only after the user has fixed what it names.

## 5. Known problems in current releases

These are being fixed. Until they are, handle them exactly like this:

- **No commit hook, or `pre-commit hook: pre-commit install failed`**: check whether `.git/hooks/pre-commit` exists in the office after setup. If it doesn't, report that as the fact: commits aren't checked by gitleaks. If `command -v python3` also found nothing, add that a missing Python 3 is the likely cause. Don't install Python yourself. Running `office up` once the user has installed `python3` installs the hook.
- **`a fresh Executor needs a valid owner email` even though you set `EXECUTOR_OWNER_EMAIL`**: the address was rejected as invalid. Ask the user for an address of the form `user@domain.tld`.
- **`office check` says `FAIL running versions: ... run office up`, and it's still there after one `office up`**: stop and report it. Never remove Executor's container.
- **`Existing .sops.yaml preserved. An authorized host must enroll this public recipient...`** on a rerun of setup in a new office: if `.sops.yaml` lists only the recipient that setup printed on this machine, you can ignore it.

## 6. Confirm, commit, hand off

```sh
office check          # every line ok or warn; exit status 0
git status --short
```

Setup never commits. Commit everything it wrote, which includes the selected packages’ applicable files: `office.ts`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `office.lock`, `.sops.yaml`, `secrets/*.enc.json` and the office's own files. Working repositories under `repos/` are checkouts of their own, which the office's `.gitignore` keeps out. All of it is safe to commit: the secrets are encrypted, and the private age key lives outside the repository. `.office/` is the tool's and stays out of Git, except `.office/seeds/`, the seed store, which is committed with `office.lock`: sync keeps the rest out through the repository's `info/exclude`, so `git add -A` leaves it alone.

If Commit Hooks and Secret Scanning are selected, the commit hook runs the office's gitleaks, which is on PATH only through the environment file setup wrote, so source it in this shell first:

```sh
# Only when setup wrote this environment file:
. ~/.local/share/office/env.sh
git add -A && git commit -m "Set up the office"
```

`office.ts`'s `git` identity applies to the office's cron jobs only. If `git commit` fails with `unable to auto-detect email address` (common on a fresh machine), ask the user whether to set the identity for this repository only. Then use the identity they gave:

```sh
git config user.name "<commit name>" && git config user.email "<commit email>"
```

If they'd rather set it globally, they can run `git config --global ...` themselves.

**Finish by telling the user:**
- Where the office is, its working repositories, and that `office check` passed.
- **If setup created an age key, back up** `~/.config/sops/age/keys.txt` somewhere safe and private. Without it, the office's encrypted secrets can't be recovered. Never commit it.
- **With a managed OpenCode server, connect the app:** run `office opencode pair` in the office folder, which prints a one-time link for the OpenCode app or a browser. The link grants access, so the user runs it.
- **Model sign-in is theirs.** An office with OpenCode can use OpenCode's free hosted models with no login. Prompts then go to OpenCode's service. For another provider, they use `/connect` in OpenCode.
- With `Office.Executor()` selected, the Executor dashboard is at `http://localhost:41440`. They get its login by running `office executor credentials` themselves.
- Anything you stopped on or skipped, with its exact output.
