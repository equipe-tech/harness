# ADR-0135: Review project decisions in the conversation

**Date:** 2026-12-29

**Status:** Accepted

## Context

A user can establish a convention in one thread and need it in another. The [saved notes editor](0093-scope-memory-to-the-project.md) links project decisions to the lifetime of their evidence. A project convention can outlive the thread that introduced it. An observer may also use a different provider from the one answering the user.

## Decision

Use one workspace-wide opt-in for observation. Keep the decisions themselves local to each project. Present a suggestion above the composer, in the card that questions use, and save only what the user approves. The [Board tab](0136-show-delegated-work-on-a-board.md) lists the decisions of the project. The interaction follows the [Superego decisions extension](https://github.com/githubnext/superego/tree/7df9054f34c55f23e78d08df0df86e18a505255a/extensions/decisions).

1. [Experimental](../../../apps/web/src/settings/components/ExperimentalPage.ts) selects the observer model and thinking effort, even before the first project exists. It names the provider that receives the messages beside the model. The initial selection is Claude Sonnet 5.6 at low effort, switched off. Changing it does not change the chat model. The switch covers current and future projects. Turning off memory for one project suspends observation and the use of decisions there, without affecting other projects.
2. After a coordinator run finishes successfully without waits, including one that resumed after background work, the [server](../../../apps/server/src/workspace-decisions.ts) can ask the observer for one change. The [input](../../../packages/thread-runtime/src/decision-input.ts) contains new human messages or structured answers with their question text, and standing decisions. It excludes files, previews, attachments, tool results, assistant replies, automatic continuations and other threads' messages. There is no backfill.
3. The [observer](../../../apps/server/src/decision-observer.ts) has no tools or write authority. The server checks the selected model, effort, account and known quota before sending. Turning the observer off, choosing another model or turning off project memory stops a review in progress. Each provider also checks this consent again immediately before it sends, including the retry after it renews its credentials. Busy, unavailable, oversized or invalid observations produce no proposal. A billing restriction suspends further observations for that account for the life of the server. The provider may report a charge only after it happens.
4. A proposal cites a literal quote from the selected human input and can add, replace or retire a decision. It stays in server memory, outside the log, until dismissal, approval, invalidation, eviction or restart. The [catalog](../../../packages/thread-runtime/src/project-decisions.ts) checks the active coordinator, workspace observer version, project version, policy, history revision and latest sequence again on approval. Editing memory notes keeps a proposal that these checks still accept. A proposal never enters another thread or a model request as guidance.
5. Approval assigns a project number. Replacement retires the previous number and links a new one. Retired decisions remain readable until explicitly forgotten. Archiving the source hides the link, not the approved text. Deleting the thread detaches the source. Removing the project deletes its decisions and numbering, not the workspace configuration.
6. With the experiment and project memory enabled, the [memory reader](../../../packages/thread-runtime/src/memory-views.ts) includes standing decisions for coordinators, but not for their side chats or workers, under the [approved context budget](0094-include-approved-notes-in-model-requests.md). A decision cannot authorize an action. The original messages stay behind their existing access checks. Manual notes retain their existing lifecycle.
7. Each review leaves a [record](../../../packages/thread-runtime/src/decision-observations.ts) of its model, duration, tokens, outcome and what the user did with the suggestion, never the message or the suggested text. Deleting the thread detaches the record. The [usage index](../../../apps/server/src/observer-usage.ts) counts these tokens as Harness work and compares them with a thread, including its workers, and with all Harness work since the first review or the first request that carried a decision. Each response also records how many characters of approved decisions it carried. Their tokens are an estimate at four characters per token.

### Conditions, changes and export

The optional **Applies when** field records a condition the user stated, not one inferred from the thread or project. An omitted field preserves the proposed or existing condition on edit. An explicit `null` clears it. The same choice can apply under different conditions. The choice and its condition stay together in guidance, ahead of the alternative and rationale.

The browser saves through `UpdateProjectDecisions` and retains the edit if the server rejects the request. The receipt is the full view, with conditions and notices.

Replacing or retiring a decision from another thread marks the retired number in the same transaction. A [passive notice](../../../packages/thread-runtime/src/decision-notices.ts) belongs only to its active source coordinator in the same project, with collaboration enabled and the cited event and revision still present. The normal decision watch shows one notice at a time. [Archiving](../../../apps/server/src/thread-archive.ts) the source ends its open watches. While pending, only the numbers and status can accompany normal model requests, as many as fit after approved notes and guidance. A request with a notice reads memory again right before it goes to the provider. A notice does not count as use of an approved decision. Dismissal clears that mark without invalidating proposals. No thread event, model call, wake or observer run is scheduled for a notice.

**Export Markdown** in the Board checks the project, thread, version and current permissions again before downloading the numbered standing choices, their conditions, alternatives and reasons. It excludes proposals, retired choices, evidence, thread metadata and review history. The user decides where to save the snapshot and whether to commit it. Later edits and revocations cannot change an exported file.

## Alternatives considered

- **Have the chat model save decisions directly.** This would make capture depend on the chat model and turn inference into a durable write.
- **Replay the implementation log to the observer.** It may contain private outputs unrelated to the user's decision.
- **Put the proposal in thread history.** An unapproved proposal could then influence a future model request.

## Consequences

The versioned observer settings live in `workspace_settings`. Changing them invalidates outstanding proposals across the workspace. A project opt-in from an earlier build never grants workspace-wide consent. Disabling the experiment prevents further observation and use of these decisions without deleting them. Existing model requests and replies cannot be recalled. An ambiguous confirmation without a structured question may yield no suggestion. A server restart loses pending suggestions, not approved choices.
