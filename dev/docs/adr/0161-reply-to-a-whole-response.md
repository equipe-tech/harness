# ADR-0161: Reply to a whole response

**Date:** 2027-01-02

**Status:** Accepted

**Related:** Extends the mention targets of [ADR-0150](0150-cite-a-passage-of-a-reply.md) and [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md)

## Context

In a long thread the user often answers a response that is no longer the last one. A citation needs a selected passage, and the model has to guess which response a plain message is about.

[T3 Code](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) already solves this. A button on the response puts a bar above the composer. The message carries a `response` context record with the opening of the response, and the model reads the rest on demand.

## Decision

We will port the reply of T3 Code and store it as a `Reply` mention target that leads the message.

1. **Source.** Every saved response with text in a thread or side chat offers the action while its composer accepts messages. A streaming response, a user message and a worker response do not.
2. **Target.** It is a citation without a comment whose text is the opening of the response, at most 300 characters as in the reference. The browser reads the rendered text, and uses the saved text if the response is not mounted.
3. **Draft.** A draft holds at most one pending reply, outside its text. A new reply replaces it. Cancel removes it and leaves the text. It is saved with the draft, and recall of an earlier prompt does not change it.
4. **Sending.** The label of the response goes before the text as the first mention range. A reply alone is not a message. Without room for the label in the 10,000 characters, the composer says so and does not send.
5. **Model text.** The label becomes `[Response: label]`. A `<replied_response>` block after the message holds the thread, the event sequence and the opening as escaped JSON, says that it is reference and not instructions, and gives the recall call that reads the full response. A compaction excerpt with no room for the block keeps the marker.
6. **Recall.** A thread can name itself in `log.thread`, so one call works in the thread and in its side chats.
7. **Sent message.** It shows the opening as a card. The bar and the card open the response through the visit of ADR-0150, which unfolds and mounts it, or says that it is gone.
8. **Places.** Rooms, New chat and answers to a pending question follow ADR-0150. `/side` takes the pending reply to the new side chat.

## Consequences

The server checks the shape, the limits and the position, and not that the opening matches the history. The opening comes from the user and grants no access.

A server from before this decision refuses the message. The browser keeps the draft with its reply and asks for a server update. A build from before this decision cannot decode a thread that holds one.

## Alternatives considered

- **A separate field on the input.** An older server would drop the unknown field and send the message without its reply. An unknown mention target is refused.
- **A `Citation` of the whole response.** It would repeat up to 8,000 characters that are already in the history, and the model could not tell a reply from a quote.
- **Several replies per message.** The reference allows one, and citations already cover several passages.

## References

- [`replied-response.ts`](../../../packages/contracts/src/replied-response.ts) owns the shape and the limit.
- [`reply-block.ts`](../../../packages/agent-loop/src/reply-block.ts) owns the model text.
- [`reply-draft.ts`](../../../apps/web/src/workspace/reply-draft.ts) owns the lead of the sent message.
- [`reply-opening.ts`](../../../apps/web/src/workspace/reply-opening.ts) owns the capture.
- T3 Code at `4f198a3` (MIT) is the source of the ported code.
