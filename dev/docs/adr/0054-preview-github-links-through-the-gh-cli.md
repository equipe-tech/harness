# ADR-0054: Preview GitHub links through the gh CLI

**Date:** 2026-12-10

**Status:** Accepted

## Context

Messages often carry GitHub links: a pull request, an issue, a review comment, or a commit. People also write short references such as `#125`, `owner/repo#120`, a commit SHA, or `@login`. The timeline showed full URLs as plain text in user messages and as plain links in assistant messages, and left short references as text. To see what a link pointed at, a person had to open it.

The server already reads GitHub through the Connections login with `gh api`, as [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md) describes. [ADR-0039](0039-keep-interface-preferences-in-the-browser.md) limited the page to `img-src 'self' blob:`, so the page loaded no remote image.

The design follows the link previews of [t3code](https://github.com/pingdotgg/t3code/tree/2de4d34308) (`apps/web/src/components/pullRequest/PullRequestLinkPreview.tsx`, `packages/source-control-github/src/shared/referenceAutolinks.ts`). No t3code source is copied.

## Decision

The browser turns URLs and GitHub references in messages into links, and the server reads a preview of a GitHub link through `gh api` when a person hovers it.

1. User messages link each `http` or `https` URL in their text. Assistant messages keep their Markdown links and autolinks. Both link GitHub references in text outside code spans, code blocks, and link labels.
2. A GitHub link shows the GitHub mark. Other web links show a local globe icon. Rendering a link sends no request to its host.
3. A reference without an owner, such as `#125` or a SHA, resolves against the `origin` remote of the thread working directory. `GetThreadGitHubRemote` returns that repository on `github.com`, or `null`. Without a repository the reference stays text. A `@login` reference links to the profile and has no preview.
4. A link to a pull request, issue, or commit opens a preview card after a short hover. `GetGitHubPreview` reads the issue or pull request with `gh api repos/<owner>/<name>/issues/<number>`, and the comment, review, or commit that the URL names. The card shows the repository, number, state, author, relative time, and the title or a text excerpt.
5. The server reads previews with the Connections login and keeps no cache. The browser keeps a preview for one minute and a remote for five minutes.
6. The page policy allows remote images only from `https://avatars.githubusercontent.com` for GitHub avatars. The server passes an avatar only from `avatars.githubusercontent.com`, and images load with `referrerpolicy=no-referrer`.
7. The preview serves no remote and refuses `GetGitHubPreview` as read-only, so cards show the URL.

## Contract

- `GetThreadGitHubRemote { id }` returns `{ owner, name } | null`.
- `GetGitHubPreview` takes `Item { owner, name, number, subject? }` or `Commit { owner, name, sha }`. A subject is an `IssueComment`, `ReviewComment`, or `Review` by ID, or a `Commit` by SHA. It returns `{ repository, item, entry, checkedAt }`. It fails with `Unavailable` when `gh` is missing, signed out, or the item is unreadable.

## Alternatives considered

- **Read GitHub over HTTPS from the browser.** Private repositories need a token in the page, and the page policy allows no outside connection.
- **Resolve every link when the message renders.** A long thread would start many `gh` processes for links nobody opens.
- **Load favicons from linked hosts.** An image can redirect to another host, and the browser cannot restrict a cross-origin image redirect to the original host. A local globe keeps the link recognizable without a request.

## Consequences

A preview needs the GitHub CLI and its login on the server machine. A reference such as `#333` in prose resolves as an issue, as on GitHub. GitHub Enterprise hosts get no preview.

## References

- [ADR-0039](0039-keep-interface-preferences-in-the-browser.md)
- [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md)
- `apps/server/src/github-previews.ts`
- `apps/web/src/workspace/github-links.ts`
- `apps/web/src/workspace/message-links.ts`
- `apps/web/src/workspace/components/GitHubLink.ts`

## Notes

- 2026-12-23: A reference shows the state of its pull request or issue before a hover. This replaces the rejection of "Resolve every link when the message renders": the browser collects the references that mount together and `GetGitHubItems` reads up to 50 of them in one GraphQL request, so the number of `gh` processes does not follow the number of links. The browser keeps a state for two minutes and does not poll. A hover still reads the preview, and a newer state from it replaces the one shown. A bare URL to a pull request, issue or commit shows a short label such as `app#7`. Without an answer the link keeps a neutral icon.
- 2026-12-23: The preview server answers for a fixed set of references instead of refusing them. It serves a remote only for the thread that shows them.
- 2026-12-23: A chip shows a state only when its text names the destination. A short label such as `#7` keeps its form when the link points at the repository of the thread, and shows `owner/name#7` otherwise. A label that names another reference stays an ordinary link without a state. A newer state from a hover replaces the cached one, so every link to the same item shows it.
- 2026-12-25: A link to a pull request that Harness follows shows the record of [ADR-0116](0116-show-one-record-and-status-per-pull-request.md). `GetGitHubItems` reads only issues and pull requests that Harness does not follow.
- 2026-12-29: This narrows items 1 and 3 for agent messages. An issue or pull request number or a commit SHA in agent prose without a repository, such as `#125`, stays text. An agent that worked on another repository wrote `#790`, and the link opened that number in the repository of the thread. Checking that the number exists does not help, because both repositories can have it. The [base prompt](../../../packages/thread-runtime/src/base-prompt.ts) asks for the full link instead. References with a repository, `@login` and Markdown links still link in agent messages. User messages and text from GitHub, such as the body of a pull request, still link every reference. [T3 Code at `7271406`](https://github.com/pingdotgg/t3code/blob/72714063c3fdcfb6ad9bc0271e9c63a6d394df96/packages/client-runtime/src/pullRequestReferences.ts) also links these references only in the text of a pull request. No source code was copied.
