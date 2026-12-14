# ADR-0063: Load GitHub project sources on demand

**Date:** 2026-12-14

**Status:** Accepted

## Context

The clone picker waited for up to five pages of repositories and could not find older ones. New project waited for every organization even for a personal repository. The active GitHub CLI account can change outside Harness while a dialog is open.

## Decision

Request one repository page at a time and load organizations only when needed. Keep the GitHub CLI as the authority for the active account. This supersedes item 2 of [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md) for paged requests and extends the creation contract in [ADR-0046](0046-create-projects-with-an-optional-github-repository.md).

1. The picker sends `{ login, page, search, owner? }` to `ListGitHubRepositories`. Pages start at one. An empty search without an owner lists recent repositories. A repository path requests that repository directly. Other searches query private and public repositories separately so public results cannot displace every private match. The response adds `hasMore`. Requests without pagination retain the previous listing behavior.
2. The browser checks the login before reusing in-memory results. Repository pages belong to one login, search and owner. Organization access is required to select an organization, not to use the verified personal login. A changed or unverified account cannot authorize a write.
3. New project sends the expected login in the GitHub target. The server checks the active credential against that login before reserving a folder and supplies the same credential to repository creation. Older clients can omit the login. The local-only flow and recovery after GitHub refuses a repository do not change.

## Alternatives considered

- **Cache the full listing.** The first request still blocks on multiple pages and misses repositories beyond the limit.
- **Trust cached login status.** A change outside Harness could expose the previous account's private results or create a repository under the wrong identity.

## Consequences

Reopening a dialog still incurs a login check. A remote name search consumes two GitHub search requests per page and can include public repositories outside the person's affiliations. GitHub's search limits apply. Recent pages can overlap when repositories receive pushes, so the picker keeps the first occurrence of each repository.

## References

- [Repository requests](../../../apps/server/src/github-repository-page.ts) and [picker results](../../../apps/web/src/projects/repository-search.ts)
- [New project state](../../../apps/web/src/projects/new-project-state.ts) and [project creation](../../../apps/server/src/project-creation.ts)
