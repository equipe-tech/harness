# ADR-0045: Clone GitHub repositories through the gh CLI

**Date:** 2026-12-09

**Status:** Accepted. [ADR-0063](0063-load-github-project-sources-on-demand.md) supersedes item 2 for paged requests.

## Context

A person who wants an agent to work on a GitHub repository must first clone it in a terminal and then add the folder as a project. [ADR-0044](0044-add-projects-from-sources-with-a-server-default-folder.md) introduced project sources and a server default folder for this purpose.

The server already reads the GitHub CLI login for Connections through `gh auth status` and signs in through `gh auth login --web`. The login lives in the `gh` credential store on the server machine. A GitHub App would add a second identity, a callback URL, and secrets that a local server cannot keep.

## Decision

1. Clone from GitHub is a project source. It uses the Connections login and its sign-in dialog, with no other GitHub identity.
2. `ListGitHubRepositories` calls `gh api user/repos` with the owner, collaborator, and organization member affiliations, sorted by the last push. It reads at most five pages of 100 repositories.
3. The server marks a repository as added when a project is the root of its Git checkout and its `origin` remote points to the repository on `github.com`. The dialog then offers Open project instead of a clone.
4. `InspectProjectTarget` reports whether a destination exists, so the dialog refuses an existing folder before the clone starts. The dialog starts no clone while the inspection of the current destination runs.
5. `CloneRepository` is a stream on the live socket. The server reserves the destination with an empty folder and clones into a private staging folder beside it with `gh repo clone <owner>/<name> <staging> -- --progress`.
6. After git succeeds, the server renames the staging folder onto the empty destination and adds the project in one uninterruptible step. When the project add fails, the server moves the checkout back to staging.
7. When git fails, the stream reports the last git error line and whether files remain. When the clone fails or the client stops the stream, the server kills the `gh` process group, removes the staging folder, and removes the destination only when it is still empty.
8. The preview lists fixed repositories and refuses `CloneRepository` as read-only.

## Invariants

- The server removes recursively only its private staging folder. It removes the destination only when the destination is still empty. An existing folder fails with `InvalidInput` and stays unchanged.
- Repository owners and names match `[A-Za-z0-9_.][A-Za-z0-9_.-]*`, and are not `.` or `..`. The destination is an absolute path. No argument starts with `-`.

## Contract

- `ListGitHubRepositories` returns `{ listedAt, repositories }`. Each repository has `owner`, `name`, `private`, `language`, `pushedAt`, and `project`, which is the added project or `null`.
- `CloneRepository` takes `{ owner, name, path }` and streams `Cloning { phase, percent, done, total }`, then `Added { project }` or `Failed { message, left }`.

## Alternatives considered

- **Use a GitHub App.** It needs a callback, secrets, and an installation per organization, and a local server cannot keep the secrets.
- **Run `git clone` with an HTTPS URL.** A private repository would need a credential helper that `gh repo clone` already configures.
- **Let git create the destination.** A folder that appears between the check and the clone would be deleted on failure.

## Consequences

A clone needs the GitHub CLI on the server machine. A person with more than 500 repositories sees only the 500 with the latest pushes. A repository is marked as added only through its `origin` remote, so a clone with another remote name shows as not added.

## References

- [ADR-0044](0044-add-projects-from-sources-with-a-server-default-folder.md)
- `apps/server/src/github-repositories.ts`
- `apps/server/src/git-clone-output.ts`
- `apps/web/src/projects/components/CloneRepositoryDialog.ts`
