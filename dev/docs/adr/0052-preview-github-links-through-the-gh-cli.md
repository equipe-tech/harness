# ADR-0052: Preview GitHub links through the gh CLI

**Date:** 2026-12-10

**Status:** Accepted

## Context

Messages often carry GitHub links: a pull request, an issue, a review comment, or a commit. People also write short references such as `#125`, `owner/repo#120`, a commit SHA, or `@login`. The timeline showed full URLs as plain text in user messages and as plain links in assistant messages, and left short references as text. To see what a link pointed at, a person had to open it.

The server already reads GitHub through the Connections login with `gh api`, as [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md) describes. [ADR-0039](0039-keep-interface-preferences-in-the-browser.md) limited the page to `img-src 'self' blob:`, so the page loaded no remote image.

The design follows the link previews of [t3code](https://github.com/pingdotgg/t3code/tree/2de4d34308) (`apps/web/src/components/pullRequest/PullRequestLinkPreview.tsx`, `packages/source-control-github/src/shared/referenceAutolinks.ts`). No t3code source is copied.

## Decision

The browser turns URLs and GitHub references in messages into links, and the server reads a preview of a GitHub link through `gh api` when a person hovers it.

1. User messages link each `http` or `https` URL in their text. Assistant messages keep their Markdown links and autolinks. Both link GitHub references in text outside code spans, code blocks, and link labels.
2. A GitHub link shows the GitHub mark. Any other web link shows the favicon of its host from `https://<host>/favicon.ico`, or a globe when the host is private, has a port, or the image fails.
3. A reference without an owner, such as `#125` or a SHA, resolves against the `origin` remote of the thread working directory. `GetThreadGitHubRemote` returns that repository on `github.com`, or `null`. Without a repository the reference stays text. A `@login` reference links to the profile and has no preview.
4. A link to a pull request, issue, or commit opens a preview card after a short hover. `GetGitHubPreview` reads the issue or pull request with `gh api repos/<owner>/<name>/issues/<number>`, and the comment, review, or commit that the URL names. The card shows the repository, number, state, author, relative time, and the title or a text excerpt.
5. The server reads previews with the Connections login and keeps no cache. The browser keeps a preview for one minute and a remote for five minutes.
6. The page policy allows `img-src https:` for favicons and GitHub avatars. The server passes an avatar only from `avatars.githubusercontent.com`, and images load with `referrerpolicy=no-referrer`.
7. The preview serves no remote and refuses `GetGitHubPreview` as read-only, so cards show the URL.

## Contract

- `GetThreadGitHubRemote { id }` returns `{ owner, name } | null`.
- `GetGitHubPreview` takes `Item { owner, name, number, subject? }` or `Commit { owner, name, sha }`. A subject is an `IssueComment`, `ReviewComment`, or `Review` by ID, or a `Commit` by SHA. It returns `{ repository, item, entry, checkedAt }`. It fails with `Unavailable` when `gh` is missing, signed out, or the item is unreadable.

## Alternatives considered

- **Read GitHub over HTTPS from the browser.** Private repositories need a token in the page, and the page policy allows no outside connection.
- **Resolve every link when the message renders.** A long thread would start many `gh` processes for links nobody opens.
- **Show only the GitHub mark without favicons.** Other links would stay indistinguishable from text, which the t3code design avoids.

## Consequences

A preview needs the GitHub CLI and its login on the server machine. Loading a favicon tells the linked host that the page rendered the link, without a referrer. A reference such as `#333` in prose resolves as an issue, as on GitHub. GitHub Enterprise hosts get no preview.

## References

- [ADR-0039](0039-keep-interface-preferences-in-the-browser.md)
- [ADR-0045](0045-clone-github-repositories-through-the-gh-cli.md)
- `apps/server/src/github-previews.ts`
- `apps/web/src/workspace/github-links.ts`
- `apps/web/src/workspace/message-links.ts`
- `apps/web/src/workspace/components/GitHubLink.ts`
