# ADR-0094: Include approved notes in model requests

**Date:** 2026-12-21

**Status:** Accepted

**Amends:** Items 2, 9 and 11 of [ADR-0013](0013-compact-the-history-without-a-model-request.md) and item 3 of [ADR-0053](0053-cap-the-compaction-window.md).

## Context

The user can approve a preference or decision for future work. Requiring the model to guess that a note exists can leave a new request without that guidance. A citation points to the original event, which can contain considerably more information than the approved note. Putting notes in the event log would make a later edit or revocation ineffective on replay.

## Decision

Read the current [approved notes](0093-scope-memory-to-the-project.md) for each ordinary model request. Include them as a bounded, clearly labeled run note before the conversation. Preserve the user's current request and the existing system prompt. Keep source messages behind explicit recall.

1. The [reader](../../../packages/thread-runtime/src/memory-reader.ts) checks the current project, worker access, personal settings, project overrides and source availability together. A disabled project suppresses both scopes. A failed read supplies no notes. A missing reader leaves standalone loops usable.
2. The [projection](../../../packages/agent-loop/src/context-memory.ts) includes preferences and decisions without requiring a keyword match. It sends the approved text, scope, kind, topic and any citation. It never follows the citation. The project comes first, then personal preferences. The newest notes come first within each scope.
3. The serialized addition fits within the smaller of 6,000 UTF-16 code units and one fifth of the compaction window expressed as a count of characters. This corresponds to about 5% of the window at the default estimate of four characters per token. Only complete records fit. When the full set exceeds that budget and recall is available, reserve space for directions to page through the rest. When project history sharing is enabled, a short instruction can describe the permitted lookup.
4. The [request builder](../../../packages/agent-loop/src/run-request.ts) and [context meter](../../../apps/server/src/workspace-meters.ts) count the same addition. The response records its size in the existing prompt character count. The response span can report counts and size. No note contents enter the span, the timeline, the compaction summary or a new event merely because they accompanied the request.
5. A change in approved text changes the provider prefix. An unchanged projection can reuse it. On an overflow before any response output, retry without the optional addition. If the rejected request carried notes, dropping them suffices to allow the one retry even when there is no reducing cut. Further attempts for that response keep them out.
6. A changed prefix requires the provider to rebuild its session from the history. A Claude Code version without structured import cannot rebuild a history with tool results. Requests on that version never carry the notes. Explicit recall still returns them.

## Alternatives considered

- **Store a copy on every turn.** Old copies would outlive the note and consume history space.
- **Send a source message with each decision.** Approval concerns the note. Opening the event requires a separate access check and can expose unrelated details.
- **Only send notes that share keywords with the request.** A standing preference or decision can apply without an explicit reference.

## Consequences

A model can use saved notes before the first compaction. They consume prompt budget and can reach the configured provider. Disabling, editing or removing a note affects later requests. It cannot remove text already sent or text that a model subsequently quoted in a reply. The existing compaction trigger stays at 80%. Including approved notes never enables automatic retrieval of older messages.
