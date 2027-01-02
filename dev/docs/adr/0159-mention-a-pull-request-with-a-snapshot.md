# ADR-0159: Mention a pull request with a snapshot of its title and branches

**Date:** 2027-01-02

**Status:** Accepted

**Amends:** [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md) with one more target.

## Context

Users refer to pull requests in almost every prompt. A typed `#123` names no repository, and the model has to guess which one it belongs to. T3 Code already has a composer trigger for pull requests, with solved cases for headings, colors, full-width punctuation, exact numbers and linked pull requests.

GitHub can be signed out, offline or rate limited, and the composer must accept text in all of these states. A pull request title is text that another person wrote.

## Decision

`#` in the composer lists the pull requests of the project. The picked one becomes a mention that stores what the user saw.

1. The mention target holds the owner, name and number, and the title, branches and state at the time of the pick. Its text is `#` plus the number. The server checks the shape and the text, and never reads GitHub to accept a message.
2. The model receives one note per pull request, with its address, title and branches. Titles and branches are JSON strings on one line with escaped brackets, and the note calls them untrusted data. The note holds no state, because the state can change before the model reads it.
3. The trigger, the ranking and the query rules follow T3 Code.
4. `SearchPullRequests` uses the GitHub transport, the rate limit state and the repository names of the pull request service of ADR-0105. A search is a request of the user, so it may use the reserve of [ADR-0127](0127-reserve-github-quota-for-the-user.md).
5. An answer that GitHub did not give is a value with a reason, not an error. The drawer shows the reason, and Enter sends the text.
6. A mention does not link the pull request to the thread.

## Invariants

- A failed or pending search never blocks typing or sending.
- The drawer never shows an answer under a query that did not ask for it.
- No text of a pull request can close its note or write a thread or group reference.

## Alternatives considered

- **Store only the repository and number, and read the title for the note.** A note must depend only on the message, so that later runs resend the same text and the provider keeps its cached prefix. A read would also make a send depend on GitHub.
- **Send a separate context block, as T3 Code does.** T3 Code stores the pull request as a review comment beside the prompt. Harness has no such attachment, and typed ranges already survive drafts, recall and retries.
- **Write the address as plain text.** This needs no contract change, but the model gets no title or branch, and the composer cannot show a chip.

## Consequences

A title in an old message can differ from the title on GitHub. A sent mention renders as a live GitHub link, which shows the current state.

An older server refuses the target. The browser then keeps the draft and asks for an update, as for thread mentions.

Only github.com is covered, as in the rest of the pull request service. Issues are not listed.

## References

- [Mention target](../../../packages/contracts/src/pull-request-mention.ts)
- [Note for the model](../../../packages/agent-loop/src/pull-request-note.ts)
- [Search](../../../apps/server/src/pull-request-search.ts)
- [Drawer](../../../apps/web/src/workspace/pull-request-mentions.ts)
- [T3 Code trigger](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/packages/shared/src/composerTrigger.ts) and [ranking](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/packages/shared/src/composerPullRequestMatches.ts) at `4f198a3` (MIT)
