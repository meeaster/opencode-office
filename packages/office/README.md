# Packages in Office Desktop

Workspace (`office`) requires Tools and Cron for its CLI tools and upgrade job. Select Desktop alongside Workspace to add the **Packages** page and its API. Select OpenCode to add workspace guidance and skills to sessions. Run `office instructions [folder]` to read the static workspace guidance without a running session.

**Installed** shows synced packages with a delivery directory, including packages withdrawn in a later plan. Select a package to highlight its direct requirements. Follow **Requires**, **Required by** or **Optional integrations** in the inspector to open another package. Optional integrations are declarations, not required dependencies.

Use **Ctrl+F** to select the current search and find a package by name, description, contribution or optional provider. Up and Down change selection. Enter opens the selected result. Escape or **Clear search** clears the query within the current filter. The index and inspector scroll independently. In a narrow window, use **Back to packages** to return to the list.

**Local** means a workspace source. Official packages come from `@office/core`; other Git collections are remote. **Issues** includes missing deliveries, withdrawn packages, unreadable evidence and differences between the plan and sync. Run `office plan` after edits to refresh the comparison. `office sync` publishes the selection.

The authenticated, read-only `GET /api/office/packages` reads plan and sync records without evaluating owner code. A missing or failed plan can leave only the sync view. Contributions are file evidence in delivered directories, not a complete registry or health check.

Desktop listens for selection, lock, publication and package-root metadata changes. Refresh rereads the index, including nested file evidence. A failed read leaves the previous snapshot visible and marked saved; an initial failure offers Retry.
