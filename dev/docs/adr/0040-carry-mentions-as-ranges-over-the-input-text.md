# ADR-0040: Carry mentions as ranges over the input text

**Date:** 2026-12-08

**Status:** Accepted. Item 8 amended by [ADR-0120](0120-mention-threads-and-groups-by-identity.md).

## Context

The approved composer turns an image, a file, a worker, or a skill that the user picks into a chip inside the message text. The sent message shows the same chips in its bubble. A chip needs a typed target that survives the history, and the label that the model and the CLI read must stay in the text.

Many readers consume user input as one string. Thread titles read `$.text` from stored JSON in SQL. Worktree slugs, compaction, recall, turn previews, request sizing, and both providers clip, prefix, join, or normalize that string. A pending question takes the next input as its answer and records `QuestionAnswered` instead of `InputQueued`.

## Decision

User input keeps its `text` and adds an ordered list of mentions. A mention is a typed range over that exact text: `{ start, end, target }`. The first target is `Image { attachmentId }`. Later targets add one variant each.

1. `start` and `end` are UTF-16 offsets into the submitted `text`, half-open `[start, end)`. The ranges are non-empty, in bounds, sorted, and never overlap, and no boundary splits a surrogate pair.
2. The text inside a range is what the model and the CLI read. For an image it equals the attachment name. An image target names an attachment of the same submitted input. The check runs against the submitted attachments, never against the images that a request projection keeps inline.
3. The agent loop checks a new input against its resolved attachments before it appends `InputQueued`, and `CreateThread` runs the same check before it creates a thread. A violation fails as `InvalidInput`. The RPC payload schema checks only the shape, so a range error never surfaces as a payload decode failure.
4. An answer to a pending question rejects mentions on both the explicit and the implicit answer path, because the answer becomes a tool result and the ranges would be lost.
5. `InputQueued`, its `UserMessage` projection, and the user `Message` of the timeline carry the mentions. Events saved before mentions existed decode with an empty list, as attachments do in [ADR-0028](0028-store-input-attachments-by-content.md). Old text never acquires a chip on replay.
6. A repeated input ID returns its receipt only when the ordered submitted mentions also match. The concurrent attempt, the saved receipt, and the loop's own prior-input check compare them.
7. Both browser composers send the exact text. They trim only to test for blank text, because a trimmed string would move every range.
8. A chip never comes from parsing text. Typing `@name` produces no mention.
9. The bubble renders the text around each range as text and each range as one chip. Only sent messages render the chip today. The composer can reuse the same chip component later.

## Alternatives considered

- **Segments.** An array of text and reference parts in place of `text` makes overlaps and stale offsets unrepresentable. It would force every string reader to flatten the parts, migrate stored events, and change the SQL that reads `$.text` for titles. It still would not prove that an image belongs to the input or that a label matches its target.
- **Markers parsed from text.** A syntax such as `@[name](id)` in the text needs an escape rule, shows the marker to every plain reader and to the model, and turns user text that happens to match the syntax into a reference.

## Consequences

Readers that clip, prefix, or join the text keep producing plain text and need no change. Titles, slugs, compaction, recall, turn previews, provider import, and the CLI never carry ranges. Every later target adds its own label and validity rule to the same check.

## References

- [ADR-0023](0023-park-runs-for-user-questions.md) defines question answers as tool results.
- [ADR-0028](0028-store-input-attachments-by-content.md) defines input attachments and their receipt rule.
- [`mention.ts`](../../../packages/contracts/src/mention.ts) owns the schema and the range check.
- [`thread-input.ts`](../../../packages/agent-loop/src/thread-input.ts) applies the check and compares a repeated input.

## Notes

- 2026-12-08: The second target is `File { path }`. The path is relative to the working directory that the server selects and has no `..` segment. Its text is `@` plus the path. The check is lexical, so a file mention opens no file, resolves no symlink, requires no existing file, and grants no access. `SearchFiles` lists candidate paths for the composer from a directory that the server selects, never from a root that the client sends.
- 2026-12-08: The third target is `Worker { thread }`. Its text is `@` and a name on one line. The loop accepts it only for a worker that the history of the addressed thread delegated to, and `CreateThread` rejects it. One deterministic projection turns worker mentions into notes after the user text of a request. The sent request, the measured request, the context estimate and its candidate cuts, the workspace meter, recall, and the compaction summary use it. The stored text and the timeline never carry a note. The previous build decodes only the `Image` and `File` targets, so it can run on the same database until a thread holds a worker mention. It cannot read a thread that holds one, so a rollback after that point needs a database copy from before the upgrade or a reader that accepts the `Worker` target. [ADR-0033](0033-route-worker-questions-and-messages-through-the-coordinator.md) records the worker ID source.
- 2026-12-08: The fourth target is `Skill { name, source }`, which the server stores with its resolved `SKILL.md` path. Its text is `/` plus the name. See [ADR-0041](0041-mention-skills-by-name-and-store-the-resolved-path.md).
