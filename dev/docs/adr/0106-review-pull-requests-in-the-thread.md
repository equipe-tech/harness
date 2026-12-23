# ADR-0106: Review pull requests in the thread

**Date:** 2026-12-23

**Status:** Accepted

**Issue:** [Harness PR 292](https://github.com/equipe-tech/harness/pull/292)

## Context

[ADR-0105](0105-track-pull-requests-beside-the-thread-history.md) shows the state of a pull request beside its thread and merges it. It left line-by-line review to a later decision. A person still opened GitHub to read the description, the conversations and the diff, to answer a reviewer, or to request a review.

These reads are larger than the state that the synchronizer polls. The description, activity and patches of one pull request matter only while a person looks at them. A line comment can be meant for the agent, for the people on GitHub, or for both.

## Decision

The environment panel shows a pull request and its changes as two views of the thread. The server reads them on demand and stores nothing. A person comments, reviews and closes the work there, and the agent still changes the code.

1. The server reads the description, the activity and the changed files only when a client asks. The synchronizer, its tables and its streams do not carry them. The browser reads them again when the observed pull request changes, when its head moves, or after a write.
2. A thread reaches only its linked pull requests and the layers of their stacks. The server refuses a read or a write for any other pull request.
3. Without a pull request, Changes shows the checkout against its merge base with the default branch, with uncommitted and untracked files. With a pull request, it shows the diff that GitHub reports for the pushed head.
4. One RPC carries every write except mark as ready and merge. It comments, replies, resolves a conversation, comments on lines, requests a review, sets automatic merge, reopens, deletes the branch, and marks a file as viewed.
5. A line comment, automatic merge and branch deletion name the head commit that the person saw. The server refuses when the head moved. A reply or a resolution also requires that the conversation belongs to the named pull request.
6. The server deletes a branch only when its pull request is merged, the branch is in the same repository and it is not the default branch. The deletion names the expected commit, so GitHub refuses a branch that moved.
7. A line comment goes to the agent. The person can also post it on GitHub. For a layer that is not checked out in the thread, the comment goes only to GitHub.
8. The request for one conversation quotes its comments. Each quoted line is marked, and the request tells the agent to treat text from GitHub as data. This amends item 7 of ADR-0105 for this request only.

## Invariants

- Opening a pull request adds no polling and no thread event.
- A reply for another pull request or an older revision never replaces the one on screen.
- A failed write keeps the text that the person typed.
- A write that GitHub did not confirm is reported as unconfirmed, not as done.

## Alternatives considered

- **Add the description and the patches to the environment stream.** Every poll would carry data that only an open page needs.
- **Always show the local diff.** It can differ from the pushed head, and a line comment on GitHub needs a line of that head.
- **Post every line comment on GitHub.** Notes for the agent would notify reviewers.
- **Send only the conversation identifier to the agent.** This keeps text from GitHub out of the message. The person would then send a request without seeing what it asks for.

## Consequences

A person can review and finish a pull request without leaving the thread. Each open page costs GitHub requests, and a view can be up to one minute old when nothing that the synchronizer observes changed.

The views have limits. Activity shows the latest 50 comments, reviews and commits and the latest 100 conversations. Changes lists at most 300 files, and a file that is binary or too large shows a notice instead of lines. Drafts of comments live in the browser session and end with a reload.

Text from a reviewer can now reach the agent through a message that the person sends. The marking lowers the risk of an injected instruction but does not remove it.

## References

- [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md), [ADR-0054](0054-preview-github-links-through-the-gh-cli.md), [ADR-0105](0105-track-pull-requests-beside-the-thread-history.md)
- [Contract](../../../packages/contracts/src/pull-request-detail.ts)
- [Detail](../../../apps/server/src/pull-request-detail.ts), [files](../../../apps/server/src/pull-request-files.ts), [writes](../../../apps/server/src/pull-request-changes.ts) and [checkout diff](../../../apps/server/src/checkout-diff.ts)

## Notes

- 2026-12-23: Changes renders its own diff and file tree. We considered `@pierre/diffs` and `@pierre/trees`, which Refined T3 Code uses. Their token colors rely on inline styles, which the server policy blocks, and they render outside Effect UI. The existing Shiki highlighter already emits classes that follow the theme.
