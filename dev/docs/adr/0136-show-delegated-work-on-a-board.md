# ADR-0136: Show delegated work on a board

**Date:** 2026-12-29

**Status:** Accepted

## Context

A coordinator can split work across many workers. Overview lists those workers, but not the plan they belong to, the order of the steps or what waits for the user. The user had to read the conversation to learn what comes next. The [project decisions](0135-review-project-decisions-in-the-conversation.md) also need a place beside the conversation.

## Decision

Draw the plan of a thread and its workers as a graph in a **Board** tab of the environment panel. The layout follows the board of [Superego](https://github.com/githubnext/superego/tree/31c484ddd215f96650afb22a44ff3574a563e6cc/profiles/lead).

1. [Experimental](../../../apps/web/src/settings/components/BoardSection.ts) turns the board on for the workspace. It starts off. While it is off, or could not be read, coordinators do not see the `board` tool and the browser does not watch a board.
2. The coordinator describes the plan with the [`board` tool](../../../apps/server/src/board-tool.ts). Each call replaces the whole plan. A lane can only wait for an earlier lane, so a plan never holds a cycle.
3. The plan has no storage of its own. The server reads it from the last completed `board` call in the thread history.
4. `delegate` accepts a `lane`. The status of the worker with that lane sets the state of the lane, so the model does not report progress. When several settled workers share a lane, the one with the latest task sets its state. A worker outside the plan has a lane of its own.
5. [`WatchThreadBoard`](../../../apps/server/src/thread-board.ts) sends the plan and, for each worker, its edit totals, current step, open question or the first line of its report. It sends at most one update per second. It follows only the coordinator and its workers, and reads the history of a worker again only after that worker records an event.
6. The current step of a command carries an intent such as `Test` or `Push`, never the command text, because a command can hold a credential.
7. The board shows the pending question of the thread. A choice there edits the draft of the question card, which stays the only place that sends an answer. A choice made while an answer is on its way applies if that answer is refused.
8. A suggested decision appears above the composer, in the same card as a question. The Board tab lists the decisions of the project. It appears when the board is on or when the thread has project decisions.

## Alternatives considered

- **Infer the plan from the conversation.** This needs another model request and can show steps that nobody agreed on.
- **Let the model report the progress of each worker.** The report goes stale between turns, and the server already knows the status.
- **Send the answer from the board.** Two places could send different answers to one question.

## Consequences

A thread shows a plan only after its model calls the tool. Without a plan, the board still shows its workers. The tool adds its description to coordinator requests while the board is on. Turning the board off hides saved plans without deleting them. The board does not merge branches or start workers.

