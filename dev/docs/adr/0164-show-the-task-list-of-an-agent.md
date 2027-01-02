# ADR-0164: Show the task list of an agent

**Date:** 2027-01-02

**Status:** Accepted

## Context

During long work, the conversation shows calls and messages but not how far the agent is or what remains. Claude Code and Codex have native tools for this, `TodoWrite` and `update_plan`. Harness runs its own loop: the [Claude launch](../../../packages/provider-claude/src/claude-launch.ts) passes an empty `--tools` list, and the [Codex request](../../../packages/provider-codex/src/responses-request.ts) sends only the tools of Harness. No native plan reaches the history.

T3 Code solves the same problem. It stores the latest list, derives step times, and shows the list in its thread details card.

## Decision

The agent sets its whole task list with one nested tool, `update_plan`, and the server projects the list from the recorded calls.

1. The tool has the name and fields of the Codex tool: `plan`, with a `step` and a `status` of `pending`, `in_progress` or `completed`, and an optional `explanation`. It runs in a cell, as [ADR-0014](0014-work-through-code-mode.md) requires. Coordinators, workers, read-only workers and side chats have it, because it changes nothing in the project.
2. The list adds no event. `ToolCallStarted` already stores the arguments of a nested call, and `ToolCallFinished` its outcome. The latest successful call wins, in the order the calls started.
3. `ThreadDetail` carries an optional `taskList` with the run that reported it. A patch carries the list only when it changed.
4. A step in progress shows as pending when the run that reported it is no longer open. The saved list keeps its status.
5. The Overview of the environment panel shows the list, collapsed to the current step. Without that view, a pill above the composer shows the current step and the count, and opens the whole list. The pill of a main thread appears only while its run is open.
6. A worker shows the pill in its header and a side chat above its own composer. Both keep it after the run ends, because neither has an Overview.

## Contract

| Situation | Result |
| --- | --- |
| Run cancelled, failed or completed with open steps | The pill of a main thread leaves. The Overview keeps the list, and the current step shows as pending |
| Run paused or waiting for an answer | The run is open, so the list stays live |
| New run that does not set a list | The earlier list stays in the Overview without a live step |
| New run that sets a list | The new list replaces the earlier one. Finished steps with the same position and text keep their time |
| Empty plan | The list disappears |
| Several steps in progress | All of them show as running. The first is the current step |
| More than 100 steps | The call fails and the earlier list stays |
| Step above 200 characters | The view cuts the text. The history keeps it |
| Restart or compaction | The list stays, because the server reads the complete history |
| Side chat | It starts without a list and never shows or changes the list of its parent |
| History without `update_plan` calls | No list |
| Older client | It ignores the optional field |

## Alternatives considered

- **A new event for the list.** An older client or server could not decode it, and it would repeat what the call already records.
- **A direct tool beside `exec`.** It would cost a full schema in each request and could not share a cell with the work that it describes.
- **A card inside the timeline.** Each update would move the conversation, and the list would scroll away.
- **The section alone, without the pill.** The environment panel starts closed, so a user would not see the progress.

## Consequences

The tool index and the prompt grow by about 450 characters, near 110 tokens in each request. New threads get the prompt line. Existing threads keep their saved prompt, but the `exec` description changes for them, so their first request after the update misses the provider cache once.

Compaction can remove the last call from the context of the model. The user still sees the list, and the agent sends a whole list on its next update.

A step records the time between updates, not the work of the agent. Steps that complete in one update do not share a duration.

## References

- [Tool](../../../packages/tools/src/update-plan.ts)
- [Projection](../../../apps/server/src/task-list.ts)
- [View](../../../apps/web/src/workspace/components/TaskList.ts)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/components/chat/ThreadDetailsTasks.tsx)
