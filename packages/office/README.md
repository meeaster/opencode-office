# Packages in Office Desktop

Selecting `desktop` adds the **Packages** page automatically. Without Desktop the required `office` package loads without the page or its API.

**Installed** shows published links, including implicitly selected core packages and packages still linked after removal from `office.yaml`. Select a package to highlight its direct requirements. Follow **Requires**, **Required by** or **Optional integrations** in the inspector to open another package. Optional integrations are declarations, not required dependencies.

Use **Ctrl+F** to select the current search and find a package by name, description, contribution or optional provider. Up and Down change selection. Enter opens the selected result. Escape or **Clear search** clears the query within the current filter. The index and inspector scroll independently. In a narrow window, use **Back to packages** to return to the list.

**Local** and **Remote** narrow the list by origin. **Issues** also includes selected packages without a valid link, rejected packages, missing direct requirements, unreadable metadata, removed selections and Git pin differences. The inspector shows the installed repository, path and ref when they differ from the request. Compare the requested ref, tracking rule, lock and installed commit before deciding whether to sync outside Desktop. A matching commit does not rule out edited files.

The authenticated, read-only `GET /api/office/packages` compares the current selection and lock with the published selection, unavailable names, links, manifests and source receipts. Built-ins show the recorded CLI commit; local links point at live sources. Contributions identify conventional Desktop crates, OpenCode plugins, skill files, Executor apps, Compose files and seed directories. They are file evidence, not a complete runtime registry. The page does not execute package definitions, inspect applied settings, run checks or infer service health.

Desktop listens for selection, lock, publication and package-root metadata changes. Refresh rereads the index, including nested file evidence. A failed read leaves the previous snapshot visible and marked saved; an initial failure offers Retry.
