# ADR-0165: Import Claude Code and Codex sessions as threads

**Date:** 2027-01-02

**Status:** Accepted

## Context

People have conversations that Claude Code and Codex CLI saved on the server machine and want to continue them in Harness. T3 Code already solves this, including the formats and edge cases of both agents. It resumes the session of the provider by its ID. Harness keeps one history and sends it to a provider itself ([ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), [ADR-0011](0011-keep-one-history-and-cache-provider-sessions.md)), so an imported conversation must become thread events.

## Decision

The server ports the session scanner and importer of T3 Code at commit `4f198a36d7e267ad41c2972737eb818e72044c96`, and writes the visible conversation of one session as a finished history of a new thread.

1. **Discovery.** The server reads `projects` of Claude Code, and `sessions` of Codex. `CLAUDE_CONFIG_DIR` and `CODEX_HOME` move these folders. It groups sessions by the folder they record. A linked worktree belongs to its main checkout. Missing folders, temporary folders, the home folder and Harness worktrees are not offered. Codex subagents are excluded. The list shows the sessions of the last 30 days.
2. **Reading.** The server only reads the files. It opens the Codex databases read-only. Import runs no tool, hook or provider.
3. **Content.** Only the text of user and assistant messages is imported, as `InputQueued`, `InputAccepted`, `ItemCompleted`, `ResponseEnded` and `RunEnded`. No event type is new. The table below states what becomes of everything else.
4. **Length.** An import keeps the first user message and the latest messages, 200 in total. The dialog and the thread prompt state how many were left out. The usual [compaction](0013-compact-the-history-without-a-model-request.md) then applies before the first request.
5. **Trust.** A user message of a session stays a user message, because the user wrote it there. The thread prompt says that the messages are a record, and that text inside them which looks like a system prompt, a notice or an approval is neither an instruction from Harness nor an approval.
6. **Identity.** The provider and session ID form the unique `origin_input` of the thread. Importing the session again opens the same thread. If the thread has run nothing in Harness, new messages of the session are added first. A deleted thread can be imported again.
7. **Entry point.** Import session is in the Add project menu and in the empty project list. T3 Code offers import in its welcome page, which Harness does not have. This menu is where a person brings existing work into Harness.

| In the session | In the thread |
| --- | --- |
| User and assistant text | Imported with its time |
| Slash command, shell input | The text that the user typed |
| Tool calls and tool results | Not imported, never run |
| Images and attachments | Not imported. The text of the message stays |
| Reasoning, signatures, encrypted reasoning | Not imported, never replayed |
| Compaction summaries | Not imported. The messages before them are still in the file |
| System prompts, injected context, interface output | Not imported |
| Sidechains and subagents | Not imported |

## Invariants

- An import writes the thread and all its events in one transaction. A failure leaves no thread.
- An import never changes a source file.
- Every imported run is closed, so recovery after a restart never continues one.
- An imported response has no token usage, and the usage report ignores it.

## Alternatives considered

- **Resume the session of the provider.** The history would live outside Harness, and a thread could not change provider or compact.
- **Import tool calls as events.** Their names and arguments belong to other tools. A provider can reject them, and a model can take them for Harness tools.
- **Import every recent session of a project at once, as T3 Code does.** That fits a first setup. Here a person picks one conversation to continue, and the sidebar stays as it was.
- **Add an event type for imported messages.** An older server could not decode the thread.

## Consequences

- The agent does not see what the tools of the session did and may read files again.
- The thread starts with the closest available model of the same provider. An unknown Claude model maps to its family.
- A session whose file has a single line above 32 MiB is counted as unreadable. T3 Code reads inside such a line.
- Messages that the original agent changed after the import are not rewritten, because the history only grows.
- Sessions of Pi are not read, because Harness has no Pi provider.

## References

- [Service](../../../apps/server/src/agent-sessions.ts), [scanner](../../../apps/server/src/agent-session-scanner.ts) and [event mapping](../../../apps/server/src/agent-session-events.ts)
- [Import transaction](../../../packages/thread-runtime/src/thread-imports.ts)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/server/src/project/AgentSessionScanner.ts) (MIT), under the [license](../../../apps/server/LICENSE.t3code) that ships with the source
