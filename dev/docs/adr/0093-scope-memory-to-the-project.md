# ADR-0093: Scope memory to the project

**Date:** 2026-12-21

**Status:** Accepted

**Supersedes:** Item 5 of [ADR-0079](0079-index-thread-history-on-demand.md).

## Context

A project can span worktrees and several concurrent threads. An operator may want to reuse a preference across projects or look up a past decision in just one project. A model's access to one thread gives it no authority to publish a durable preference, share other threads or approve an interpretation of a tool result.

## Decision

Keep user-approved notes separate from the original events. Allow broader recall within a project only when the user enables it. Recheck access at the source of each read.

1. [Personal preferences](../../../packages/contracts/src/memory.ts) apply across projects that use memory. Project notes can contain preferences and decisions. Normalize a topic using NFKC, whitespace folding and lowercase. A visible project note wins over a personal one with the same topic. A scope holds at most 64 notes with 80 characters per topic and 1,200 per body.
2. The [catalog](../../../packages/thread-runtime/src/saved-memory.ts) compares a version on each save, edit, removal, policy change and clear. A transaction either updates the scope and returns its new version or rejects the entire change. Clearing removes the notes and resets sharing and worker access. It preserves the enabled switch.
3. A project decision requires an [evidence link](../../../packages/thread-runtime/src/memory-evidence.ts) to a visible record in an active coordinator thread in that project. Save checks the sequence and history revision again. A saved note conveys its own text and citation. Opening the linked event is a separate operation under the current history policy.
4. [Access](../../../packages/thread-runtime/src/thread-references.ts) uses the catalog project, falling back to the working directory of a legacy thread. Exclude archived threads, removed projects, other projects, workers as sources and the calling coordinator. With private history, only an explicit link in accepted user input grants access to another thread's user messages and answers for that run. The explicit link remains available when saved memory is switched off.
5. The user can allow the model to list and search active coordinator threads in that project. User-only access excludes thread titles, assistant replies and tool calls. Full sharing adds titles, assistant text, tool arguments and outcomes. Shared reads omit attachments, mention metadata and image payloads. User-only searches read just the allowed sources. Full searches recheck permission for index updates and reads. A pagination cursor confers no access.
6. Workers have no access to saved notes or shared history by default. Their coordinator's project can enable them. Each lookup still checks the coordinator and the same project policy. The [recall tool](../../../packages/tools/src/recall.ts) has no write operation. A caller can look up notes, page through sessions, search a single log or open one sequence.

## Lifecycle

The [schema](../../../packages/thread-runtime/src/memory-schema.ts) adds two tables beside the catalog. An empty installation has no notes, private history and no worker access. Archiving a source or changing its history revision hides linked notes from the model. Restoring the same revision can make a note visible again. Deleting the source thread drops linked notes and changes their scope version. Removing a project suspends any saved policy and resets its sharing grants. Local settings and the log have separate lifetimes.

## Workspace access on 2026-12-21

The authenticated [workspace](../../../apps/server/src/workspace-handlers.ts) offers a scoped editor and a source picker. The [picker](../../../apps/web/src/settings/components/MemorySources.ts) can identify a tool receipt by name, sequence and call status. The server keeps arguments and outcome text out of picker responses, including reads of a single sequence. A model's explicit recall of an allowed event follows the history policy above. Preview exposes no notes or evidence and accepts no updates.

## Alternatives considered

- **Extract notes during every append.** An automatically written summary can discard a future detail and can promote an observation without the user's approval.
- **Search every project by default.** Both the choice of project and the set of eligible authors matter. A caller should be able to ask about one project without bringing unrelated history into a provider request.
- **Grant access at tool creation.** A long-running coordinator or worker could keep reading after revocation.

## Consequences

Users maintain the small set of approved notes. [Log search](0092-persist-thread-search-cursors.md) remains available for original evidence. Disabling access blocks future reads. Text already returned may remain in the calling thread and may already have reached a provider. These checks govern recall. They do not limit [local operating system access](0019-run-tools-without-approvals-or-a-sandbox.md).
