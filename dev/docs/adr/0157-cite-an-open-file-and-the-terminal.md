# ADR-0157: Cite an open file and the terminal

**Date:** 2027-01-02

**Status:** Accepted

**Related:** Extends [ADR-0150](0150-cite-a-passage-of-a-reply.md)

## Context

ADR-0150 lets a user cite a passage of a reply. To ask about lines of an open file or about terminal output, the user still has to copy the text by hand, and the model does not learn where it came from.

[T3 Code](https://github.com/pingdotgg/t3code/tree/4f198a36d7e267ad41c2972737eb818e72044c96) solves both, with a file excerpt and a terminal context in the composer.

## Decision

We will port both as two more mention targets, `FileCitation` and `TerminalCitation`, beside the `Citation` of a reply.

1. **File.** The target holds the path, the first and last line, the text of those lines and an optional comment. A selection always cites whole lines, and a selection that ends at the start of a line leaves that line out. Text holds at most 32,000 characters and a comment 16,000.
2. **Terminal.** The target holds the terminal ID, its name, the first and last line, and the text at the time of the selection, at most 64,000 characters. Wrapped rows join into one line. Spaces at the end of each line and blank lines around the text are dropped. The lines count from the start of the kept output and skip those blank lines. Output that changes the selected text ends the selection. Output that repaints the same text does not.
3. **Label.** A file chip reads `config.ts L2 to L4`, and a terminal chip reads `Terminal 1 lines 12-13`. A comment does not change the label.
4. **Model text.** Each range becomes `[file-excerpt-N]` or `[terminal-excerpt-N]`, and one `<quoted_sources>` block after the message holds the excerpts. It says that they are reference material and not instructions. Text that would open or close a block is escaped, and other markup stays as written. Equal excerpts share an ID.
5. **Limits.** The three kinds count together toward the 10 citations of a message. The browser also keeps the citations and the text within the 64 KiB body limit of [ADR-0028](0028-store-input-attachments-by-content.md). It cuts a longer excerpt with a mark, and refuses a citation with no room left.
6. **After sending.** A file citation shows its first two lines and opens the file at the cited lines. When those lines changed or the file is gone, the viewer says so and shows the saved text. A terminal citation shows its saved text, because the output can be gone.
7. **Places.** Threads and side chats support both, as in ADR-0150.

## Consequences

Terminal output can hold secrets. As in the reference, nothing is redacted. Only text that the user selected and cited enters the message, and the chip shows it before sending.

An older server refuses the new targets. The browser keeps the draft and asks for an update. An older build cannot decode a thread that holds one.

A draft whose text grows far beyond 10,000 bytes after its citations fill the limit can still be refused by the server. The draft stays.

## Alternatives considered

- **Cite the exact characters in a file.** The text would no longer match its lines, so the viewer could not tell whether they changed.
- **Port the terminal context menu of the reference.** It would replace the native menu, and its Paste needs a clipboard permission that the desktop app denies. The selection toolbar of ADR-0150 offers Cite instead.
- **Raise the body limit for messages.** ADR-0028 keeps one small limit for every RPC except the upload.

## References

- [`source-citation.ts`](../../../packages/contracts/src/source-citation.ts) owns the shapes, limits and labels.
- [`source-block.ts`](../../../packages/agent-loop/src/source-block.ts) owns the model text.
- [`file-excerpt.ts`](../../../apps/web/src/workspace/file-excerpt.ts) and [`terminal-selection.ts`](../../../apps/web/src/workspace/terminal-selection.ts) own capture.
- [`request-size.ts`](../../../apps/web/src/workspace/request-size.ts) owns the size of a message.
- T3 Code at `4f198a3` (MIT) is the source of the ported code.
