# ADR-0044: Add projects from sources with a server default folder

**Date:** 2026-12-09

**Status:** Accepted

## Context

A person could add a project only from the New chat project search. The search listed server folders only after the person typed a path that starts with `~/` or `/`. The sidebar had no entry point, and a first launch showed an empty list with no next step.

The server owns every path, as [ADR-0003](0003-run-agents-through-one-local-server.md) requires. The browser can run on another machine than the server, so a browser file picker cannot choose a server folder. Later sources, such as a clone or a new repository, need a parent folder on the server.

## Decision

1. Every add-project entry point offers the same list of project sources. The sidebar header, the New chat project selector, and the empty sidebar show it. The first source is Open folder.
2. Open folder is a dialog that browses server folders through `BrowseFolders`. The path field starts at the default folder. The list filters by the last typed segment. A click selects a folder, and a double click or Tab enters it. Enter or Add project adds the selected or first matching folder through `AddProject`.
3. The server owns one default folder per thread database. `GetProjectDefaults` returns the machine name and the default folder, and `SetDefaultFolder` saves it. The server stores the real path in the `workspace_settings` table and shows it with `~` for the home directory.
4. When the saved folder is missing or never saved, the server falls back to `~/Workspaces`, then to the home directory.
5. Settings has a Projects page with the default folder field. Enter or Save stores the edit, and the server refuses a path that is not a directory.
6. The preview serves a fixed default folder and refuses `AddProject` and `SetDefaultFolder` as read-only.

## Invariants

- The browser never sends a path that it resolved itself. The server expands `~` and resolves links.
- `SetDefaultFolder` saves only an existing directory.
- An added project opens a new chat in that project, from every entry point.

## Contract

- `GetProjectDefaults` returns `{ host, folder }`.
- `SetDefaultFolder` takes `{ path }` and returns `{ host, folder }`. It fails with `InvalidInput` when the path is not a directory, and with `ReadOnly` in the preview.

## Alternatives considered

- **Keep the typed path in the New chat search.** A person must know that a path prefix triggers the folder list, and the sidebar still has no entry point.
- **Store the default folder in browser storage.** The folder belongs to the server machine, so another browser or the CLI would not see it.
- **Use a native folder picker.** The browser cannot read the server file system when it runs on another machine.

## Consequences

A clone or a new repository can join the source list and read the same default folder. The New chat project search still accepts a typed path. The default folder applies to one thread database, so two servers with separate databases keep separate folders.

## References

- [ADR-0003](0003-run-agents-through-one-local-server.md)
- `apps/server/src/project-folders.ts`
- `packages/thread-runtime/src/workspace-settings.ts`
- `apps/web/src/projects/project-sources.ts`
- `apps/web/src/projects/components/OpenFolderDialog.ts`
- `apps/web/src/settings/components/ProjectsPage.ts`
