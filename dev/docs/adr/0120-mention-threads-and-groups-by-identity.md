# ADR-0120: Mention threads and groups by identity

**Date:** 2026-12-26

**Status:** Accepted

**Related:** Amends item 8 of [ADR-0040](0040-carry-mentions-as-ranges-over-the-input-text.md) and extends item 4 of [ADR-0093](0093-scope-memory-to-the-project.md)

## Context

A user can copy a thread as `[[thread:ID]]` and paste it into another thread of the same project. The composer shows the raw marker, and the only way to get one is the menu of the source thread. A [group](0113-limit-thread-coordination-by-rules-instead-of-grants.md) has an ID, but nothing refers to it, so asking an agent about a group means one marker per member.

A group changes after a message is sent. Members join, leave, and are archived, while the history of the message must not change.

## Decision

We will add `Thread { thread }` and `Group { group }` to the mention targets, and use one written marker for each so that a reference survives plain text.

1. **Label.** The text of either range is `@` and a name on one line, as for a worker. The browser writes `[[` in a name as `[`, and breaks a marker in any label whose chip becomes text, so a label never becomes a reference. The name is a copy from the moment of insertion. The ID identifies the target.
2. **Marker.** `[[thread:ID]]` and `[[group:ID]]` carry a percent-encoded ID. The browser writes the marker, not the label, when the user copies a thread or group chip. The CLI can send the marker as text.
3. **Paste.** The composer turns a pasted marker into a chip only when the workspace snapshot has that thread or group in the project of the draft. It leaves out the open thread, the threads that the user is archiving or deleting, and markers inside code. Any other marker stays text. Typing a marker, or `@` and a name, never creates a chip. This is the only exception to item 8 of ADR-0040, and it never runs on stored messages.
4. **Picker.** `@` lists eligible threads and groups from the snapshot that the browser already holds, with a fixed limit per section. It sends no request for them. A query can hold spaces while a name still matches. Such a query searches no files and picks nothing without an explicit choice, because ordinary prose can also match a name.
5. **Submission.** The server checks the range and the label. It does not check that the target exists, because the reference grants nothing by itself.
6. **Access.** A reference in accepted user input gives that run the access that ADR-0093 gives an explicit thread link: user messages and answers of unarchived coordinators in the same project. A mention and a marker are equal. A marker that touches a mention range is part of a label, such as a thread title that an agent chose, and grants nothing. Agent input, worker input, and continuations grant nothing.
7. **Current members.** A group reference covers the members at the time of each read. The server resolves them in the transaction that reads. The message and the note to the model never list members.
8. **Reading.** The model lists or searches the members of a group through `recall`, in pages, and opens one member at a time. No history enters the request until the model asks. The instruction stays in the message after the access ends, so that later requests repeat the same text.

## Consequences

A thread that joins a group during a run becomes readable to that run, and a thread that leaves stops being readable. Text that a run already read stays in its history.

An agent can add a thread of the project to a referenced group and then read its user messages in that run. [ADR-0113](0113-limit-thread-coordination-by-rules-instead-of-grants.md) limits organization by tool descriptions, not by a server check, and the read stays within the project and the run.

A continuation holds no reference, so a run that continues after a stop, a quota pause or a background wait needs a new one.

A renamed thread or group keeps its old label in sent messages.

A server from before this decision refuses a message with one of these mentions. The browser keeps the draft and asks for a server update.

A build from before this decision cannot decode a thread that holds one of these mentions. This includes a browser tab that stayed open during the upgrade, which needs a reload. A rollback after the first one needs a database copy from before the upgrade, as for worker mentions. A marker sent as text does not cause this.

The first start after the upgrade builds an index of accepted inputs over the whole event table, which can delay the first read of a large database.

## Alternatives considered

- **Store the members in the message.** The access would not follow the group, a large group would enlarge every message, and the copy would still need a check at each read.
- **Put the marker inside the range.** The model, titles, and compaction would read an opaque ID instead of a name.
- **Markdown links with a side record, as in [T3 Code](https://github.com/pingdotgg/t3code/blob/9d472bc8c7b29ad97e394e8d179d03239a069ed0/packages/shared/src/composerContextReferences.ts).** Ranges already carry the target. Links would add a second format and a Markdown parser to the paste path.
- **List threads under `/`.** That drawer runs commands and skills. `@` already names files and workers.

## References

- [`mention.ts`](../../../packages/contracts/src/mention.ts) owns the targets, markers, and label rule.
- [`thread-references.ts`](../../../packages/thread-runtime/src/thread-references.ts) owns access.
- T3 Code at `9d472bc` (MIT) is a design reference for the picker and the paste. No source code was copied.
