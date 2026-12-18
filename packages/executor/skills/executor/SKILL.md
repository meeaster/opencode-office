---
name: executor
description: Configure the Office Executor service, select or adopt catalog apps, check contributed app sources, link accounts or recover owner access.
---

# Office Executor

Use `office-executor` by app name. Check `office compose status` and `office apps check` before assuming a selected app is installed.

- **Service:** set `office.executor.enable = true;` in the configuration flake. Build and review the Home Manager generation. After an approved switch, run `office compose up` and `office compose check`. Review backups and pending service changes before `office compose up --upgrade`.
- **Catalog:** set `office.executor.catalogApps = [ "whoop" ];` or merge the desired IDs into the existing list. Set `office.executor.catalogOnlyContext = true;` for catalog-only session guidance. Office blocks catalog installation and deployment. Verify the independently installed app with `office apps plan` and `office apps check`.
- **Sources:** `office apps adopt ID` copies a selected installed catalog app into an absent workspace folder. For a package, declare `office.executor.apps.<slug>.source = ./app;` and optional public `settings`. Keep secrets outside every source. `office apps plan` needs screened dependencies matching the served apps version.
- **Accounts:** once sources match, use `office apps link`. The owner opens private connection links in their browser and completes consent. Removing a selection leaves remote accounts intact.
- **Credentials:** `office apps setup` creates or recovers the local key. Only the owner may run `office apps credentials` in a private terminal. Never capture its output or print the key. `.office/executor/connection.json` names the endpoint and private environment file.
