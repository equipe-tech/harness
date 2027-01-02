# ADR-0150: Cite a passage of a reply

**Date:** 2027-01-02

**Status:** Accepted

**Related:** Extends the mention targets of [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md) and [ADR-0120](0120-mention-threads-and-groups-by-identity.md)

## Context

A user who wants to discuss one sentence of a long reply has to copy it by hand. The model then cannot tell the quote from the request, and the message keeps no way back to the passage. The only action on selected text was Ask in side chat, which pasted the passage as a Markdown quote.

[T3 Code](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) already solves this, including selections that end in the next block, formulas, repeated passages and replies that changed. It stores a citation as a Markdown link whose URL holds the quote. Our composer text carries typed ranges instead of links.

## Decision

We will port the T3 Code citation and store it as a `Citation` mention target. The quote lives in the target, and the message text holds only a short label.

1. **Target.** It holds the thread, the event sequence of the reply, the exact text, an optional comment, the start and end, and up to 32 characters of context on each side. Text and comment hold at most 8,000 characters each, as in the reference. A message holds at most 10 citations, because the quotes do not count toward the 10,000 characters of the visible text.
2. **Label.** It is the start of the comment, or of the quote without one, on one line of at most 65 characters.
3. **Capture.** The offsets count folded white space, so a change of layout does not lose the passage. A formula counts as its source. Controls and hidden text do not count.
4. **Model text.** One projection replaces each range with `[assistant-quote-N]` and adds one `<assistant_citations>` block after the message. The block is JSON with escaped markup, and says that the quote is reference material and the comment is from the user. Equal citations share an ID. The result depends only on the message, so later requests repeat the same bytes.
5. **Finding the passage.** The browser looks for the text with its context on both sides. It never guesses between equal matches. Without a match it shows the reply and says that the text changed. Without the reply it says so, and the quote stays in the message.
6. **Plain text.** Copying writes the quote and its comment, not the label. Copying inside the browser also keeps the citation.
7. **Trust.** The server checks the shape, the label and the limits. It does not compare the quote with the history, because the quote comes from the user and grants no access.
8. **Places.** Threads and side chats support citations. Rooms and New chat do not offer them, because a room post accepts only thread mentions and New chat has no reply to cite. An answer to a pending question keeps rejecting mentions.
9. **Comment editor.** After Cite it opens at the passage: with Save under the pointer after a mouse click, and below the last line after a key or a touch. It flips and moves to stay in the window without covering the quote while there is room. When the passage scrolls out of view or behind the composer, the editor waits above the pencil of the chip, and it returns with the passage. A passage that leaves the page keeps the editor at the chip with its draft unsaved. The pencil opens the editor above the chip.

## Consequences

Ask in side chat puts a citation in the draft of the side chat, so the passage keeps its link to the parent.

A compaction excerpt with no room for the block keeps the label and drops the quote. The full input stays in the history.

A server from before this decision refuses a message with a citation. The browser keeps the draft and asks for a server update. A build from before this decision cannot decode a thread that holds one, as with the targets of ADR-0120.

## Alternatives considered

- **Keep the link format of the reference.** It would add a second reference format and a Markdown parser to the composer, and the quote would use up the visible text limit.
- **Insert a Markdown quote.** The model cannot separate the quote from the request, and the message loses the passage.
- **Store only the position.** The quote would change or disappear with its source.

## References

- [`assistant-citation.ts`](../../../packages/contracts/src/assistant-citation.ts) owns the shape, limits and label.
- [`citation-block.ts`](../../../packages/agent-loop/src/citation-block.ts) owns the model text.
- [`citation-selection.ts`](../../../apps/web/src/workspace/citation-selection.ts) owns capture and search.
- [`citation-comment-place.ts`](../../../apps/web/src/workspace/citation-comment-place.ts) and [`citation-comment-source.ts`](../../../apps/web/src/workspace/citation-comment-source.ts) own the place of the comment editor.
- T3 Code at `4f198a3` (MIT) is the source of the ported code.
