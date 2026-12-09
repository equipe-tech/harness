# ADR-0046: Create projects with an optional GitHub repository

**Date:** 2026-12-09

**Status:** Accepted

## Context

A person who starts a new project must create a folder, run `git init`, create a GitHub repository, and add the folder as a project. [ADR-0044](0044-add-projects-from-sources-with-a-server-default-folder.md) and [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md) cover existing folders and existing repositories, but not a new one.

The GitHub step can fail after the folder exists. The account can lack permission in an organization, or the name can already exist on GitHub. The folder is still a valid project.

## Decision

1. New project is the first project source. It takes a name, a location that starts at the default folder, and an optional GitHub repository with an owner and a visibility.
2. `CreateProject` is a stream on the live socket. The server creates `<location>/<name>` and runs `git init`, then reports `FolderCreated`.
3. With a GitHub target, the server runs `gh repo create <owner>/<name> --private|--public --source <folder> --remote origin`, then reports `GitHubCreated`.
4. When `gh repo create` fails, the server reports `GitHubFailed` with `Taken`, `Forbidden`, or `Failed` and ends the stream. The folder and its Git repository stay, and no project is added.
5. After `GitHubFailed`, Create without GitHub adds the folder through `AddProject`.
6. `ListGitHubOrganizations` reads `gh api user/orgs`. The owner list is the Connections login followed by its organizations.
7. The preview lists one fixed organization and refuses `CreateProject` as read-only.

## Invariants

- The name matches the GitHub repository name pattern of [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md), so the folder and the repository share one name.
- An existing folder fails with `InvalidInput` and stays unchanged.
- The server removes the new folder only when `git init` fails or stops.

## Contract

- `CreateProject` takes `{ name, location, github }`, where `github` is `null` or `{ owner, visibility }`.
- The stream reports `FolderCreated { path, shown }`, then `GitHubCreated` when a GitHub target exists, then `Added { project }`. `GitHubFailed { reason, message }` replaces the last two events when GitHub refuses the repository.

## Alternatives considered

- **Create the GitHub repository first.** A refusal would then leave nothing local, but the person would lose the folder step that already works without GitHub.
- **Remove the folder when GitHub refuses.** The person would lose a valid project and must start again.
- **Push an initial commit.** An empty repository needs no commit, and an agent can make the first commit in a thread.

## Consequences

Back after a GitHub refusal returns to the form while the folder still exists, so the same name shows as taken. The person picks another name or adds the folder with Create without GitHub. The owner list shows every organization, including organizations that refuse new repositories.

## References

- [ADR-0044](0044-add-projects-from-sources-with-a-server-default-folder.md)
- [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md)
- `apps/server/src/project-creation.ts`
- `apps/web/src/projects/components/NewProjectDialog.ts`
