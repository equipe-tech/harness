# ADR-0167: Send one prompt to several models with one start per model

**Date:** 2027-01-02

**Status:** Accepted

## Context

A user wants to compare how several models answer the same prompt. T3 Code already has this feature: Shift adds a model in the picker, and a send starts one background thread per model, each in its own worktree. It handles failed starts, uncertain replies and a newer draft.

Harness differs in three ways. `CreateThread` is idempotent by input ID. New chat drafts are saved in the browser and survive a reload. Each thread start already has a receipt and a retry on the server.

## Decision

1. New chat keeps the picked models and their thinking, speed and account in the draft. A plain pick replaces the whole choice. Shift with a click or Enter adds or removes one model. There is no limit, as in the reference.
2. A send makes one `CreateThread` request per model, or `CreateThreadInGroup` in a group. No RPC is added. Each request has its own input ID.
3. Every request asks for a new worktree. A chosen worktree, branch or current checkout supplies only the base branch. A project without a Git commit cannot send to several models.
4. The user stays in New chat. The composer clears at once and keeps the picked models. Another new chat starts with one model.
5. The browser stores the sent draft with the requests that have no confirmed start. A confirmed start removes its model. After a failure or a reload, the draft returns with only the unconfirmed models, and an unchanged request reuses its input ID.
6. If the user has written a newer message, the newer message stays. The unsent prompt waits in New chat until the composer is empty.
7. The threads have no new relation to each other. They join a thread group only when the send starts from that group.

## Alternatives considered

- **One RPC for all models.** An older server would reject it, and a partial failure would need a second receipt model beside the one that each start has.
- **Put the threads in a new group.** The reference does not do it, and a group would appear in the sidebar for each comparison.
- **Ask the user to inspect an uncertain thread before a retry, as the reference does.** The server returns the same thread for the same input ID, so a retry cannot make a duplicate.

## Consequences

Each model uses its own quota. The model selector and the name of the send button state the number of models. A model at its usage limit still starts, and its thread shows the limit. A model whose account is signed out blocks the send, because the first run would fail.

A reload drops images from the saved draft, as for any New chat draft. A request with images then counts as changed and gets a new input ID. If the lost reply belonged to a start that the server accepted, sending the restored text starts another thread.

Each thread asks for its own branch name. If two suggestions match, the later thread keeps its provisional branch name under [ADR-0060](0060-name-automatic-branches-after-input-submission.md).

## References

- [Model choice and requests](../../../apps/web/src/workspace/new-chat-fanout.ts), [stored starts](../../../apps/web/src/workspace/model-fanouts.ts) and [results](../../../apps/web/src/app-model-fanout.ts)
- [ADR-0055](0055-manage-automatic-worktree-branches.md) and [ADR-0107](0107-coordinate-independent-threads-through-requests.md)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/components/chat/useMultipleModelSend.ts) (MIT)
