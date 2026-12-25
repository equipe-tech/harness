# ADR-0095: Isolate experimental context policies

**Date:** 2026-12-21

**Status:** Accepted. Item 4 is withdrawn: [later decision](#later-decision).

**Amends:** Item 6 of [ADR-0013](0013-compact-the-history-without-a-model-request.md). Extends item 1 of [ADR-0079](0079-index-thread-history-on-demand.md).

## Context

A correction can be more useful than an earlier decision. A summary has limited space and the latest request may not repeat the original wording. Changing the cut boundary and inserting older messages affect different parts of a request. Either can increase cost or make the model favor stale information. Finding an event by sequence does not establish whether a model will use it correctly.

## Decision

Keep the normal trigger at 80% of the [compaction window](0053-cap-the-compaction-window.md) and the normal retained target at half the window. Keep automatic reinsertion of historical messages disabled. [User-approved notes](0094-include-approved-notes-in-model-requests.md) use the memory settings independently.

1. The [summary compiler](../../../packages/agent-loop/src/history-summary.ts) can give priority to sourced user requests with explicit corrections, decisions and reasons within its existing budget. It can include an answered question from a prior run. The compacting run retains its complete answered exchanges. The first request and [frequent topics](0079-index-thread-history-on-demand.md) keep their priority. Lexical hints never create a saved note.
2. [ContextExperiments](../../../packages/agent-loop/src/context-memory.ts) has two independent switches. Both default to false. Only a controlled evaluation supplies overrides. Workspace settings and saved policies cannot turn them on.
3. With adaptive compaction enabled, the previous generation of the same model since the latest cut can reserve 125% of its output tokens. The trigger stays between 55% and 80% of the window. The retained target is also capped at 65% of that trigger. A cut must still reduce context and preserve held work.
4. With reinsertion enabled, a request referring to earlier work can cause the reader to reopen up to three user sources from a cut. It checks the earlier input and its acceptance, the run, the cut and later corrections. It skips held input, plainly visible excerpts and tool output. It restores a later correction only when the correction shares a topic with the matched request. It checks the memory policy after it reads the sources. Excerpts share the bounded space left by approved notes. After a new cut, they also fit within the space that the cut frees. Without this switch, the ordinary request path skips source selection and source reads.
5. [Provider continuations](../../../packages/provider-claude/src/session-plan.ts) must still match the acknowledged prefix. A new transient note can precede a user message. An ordinary run note, a change to the acknowledged prefix or a broken tool exchange requires a fresh request.

## Alternatives considered

- **One memory switch for all behavior.** Turning on approved preferences would also authorize automatic reads of the conversation.
- **Choose a trigger from a replay benchmark.** Replay measures latency and memory. It cannot assess unnecessary cuts, missed corrections or the quality of a provider's answer.

## Consequences

The user can save notes and the model can request original evidence explicitly. Archived history remains available to the existing compaction and recall paths. Before enabling either experiment, compare it separately with the default on the same histories using representative providers. Include corrections, unavailable tools, forgotten notes, stale sources, unanswered questions and overflow. Check the answer against its source, inspect unwanted disclosures and compare actual input, output, cache use, retries and cost. Scripted providers and retrieval coverage alone cannot establish model quality.

## Later decision

2026-12-25: Automatic reinsertion is removed. No setting or evaluation ever turned it on. Item 4 no longer applies. In item 2, [ContextExperiments](../../../packages/agent-loop/src/context-memory.ts) keeps one switch, for the adaptive trigger. The user can still save a note, and the model can still look up the original event. Items 1, 3 and 5 do not change.
