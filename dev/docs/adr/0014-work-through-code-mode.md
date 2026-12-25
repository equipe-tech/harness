# ADR-0014: Work through code mode

**Date:** 2026-12-02

**Status:** Accepted

## Context

Codex gives the GPT-6 models one JavaScript tool, `exec`, and a `wait` tool. Their catalog entries set `tool_mode` to `code_mode_only`, so the models were trained to work through scripts.

- **Codex.** A script runs in a V8 isolate in a separate host process. It reaches the machine only through `tools.<name>` calls, and each nested call passes through the same approvals and hooks as a direct call. The model sees only what the script outputs. A script that runs past its yield time returns a cell ID, and `wait` continues it.
- **pi.** Its `codemode` extension runs QuickJS in a worker. Direct tools stay visible by default.
- **Eta.** Its `esmrun` tool runs scripts in `node:vm` inside the host process. Scripts reach the file system, the network, and the shell directly, and part of that access bypasses the authorizer.
  - Eta also adds conveniences that Codex lacks: the last expression becomes the result, helper functions wrap file operations, and a ledger records the script line of each call.

[ADR-0010](0010-give-agents-orchestration-as-native-tools.md) makes orchestration a set of tools, and [ADR-0012](0012-run-the-agent-loop-item-by-item.md) requires every long tool to yield.

## Decision

Models work through code mode as in Codex. `exec` runs JavaScript in an isolated runtime that reaches only Harness tools, and the work tools are callable only inside it.

1. The model sees `exec`, `wait`, and a short list of direct-only tools, such as a question to the user.
2. File, command, and orchestration tools are callable only as `tools.<name>` inside a script. Each thread receives the tools of its role, as [ADR-0010](0010-give-agents-orchestration-as-native-tools.md) requires.
3. `exec` takes raw JavaScript when the provider supports free-form tools. Otherwise it takes a JSON object with a `code` field.
4. A script runs in an isolated runtime in a worker or a child process. It has no file system, network, process, or module access, and only nested tool calls reach the machine.
5. A nested tool call passes through the same pipeline as a direct call: validation, the lock from [ADR-0012](0012-run-the-agent-loop-item-by-item.md), and execution. `exec` and `wait` only drive a cell and hold no lock while it runs, so a nested call never waits for its own cell.
6. Each nested call is a turn item with its cell ID and the script line that made it. It is committed before it runs, and the timeline shows it under its cell.
7. Nested results stay out of model requests. The model sees only the values that the script outputs and the value of its last expression.
8. `exec` returns a running result with a cell ID after its yield time, which is 10 seconds by default as in Codex. `wait` continues a cell or ends it.
9. Interrupt input makes the running cell yield at once.
10. Nested calls run without approvals or an OS sandbox, like direct calls under [ADR-0019](0019-run-tools-without-approvals-or-a-sandbox.md). The code mode script itself remains isolated.
11. `store` and `load` keep JSON values for the thread between cells. A long process, such as a development server, lives in a command session of the server, never in a script.
12. Helper functions, such as `search`, `view`, and `edit`, call nested tools and add no access of their own. A delegation helper calls the coordinator-only task tool from [ADR-0010](0010-give-agents-orchestration-as-native-tools.md). The server creates the dispatch when the task is ready, as [ADR-0007](0007-coordinate-agents-through-tasks-dispatches-and-mailboxes.md) describes.
13. After a crash, a running cell ends as interrupted. Its committed nested calls show the model what ran, and the cell is never replayed automatically.
14. Every model uses code mode by default. A model profile can also expose the work tools directly only after an evaluation on the same tasks shows a gain.

## Invariants

- A script reaches the machine only through nested tool calls.
- Every nested call is committed before it runs and has exactly one result.
- No cell holds the agent loop longer than its yield time.

## Alternatives considered

- **Direct tools only, as in pi by default.** GPT-6 models would work outside the format that they were trained on, and every intermediate output would enter the context.
- **Code mode as an option beside direct tools.** It doubles the surface that each model learns and that each profile tests.
- **A full runtime in the server process, as in Eta.** A script could block, leak, or crash the server, and direct shell and network access would bypass the tool pipeline.
- **Live objects between cells, as in Eta.** They cannot be committed and disappear on a restart.

## Consequences

Intermediate tool outputs stay out of the context, and a script can run independent calls in parallel.
The timeline and crash recovery handle nested calls.
Claude sends scripts as escaped JSON strings, so its edit error rate needs the evaluation in item 14.
The runtime is a new runtime dependency or a new component. A later ADR chooses it after a test of yield and cancellation, as [ADR-0001](0001-build-on-effect-and-effect-ui.md) requires. `@earendil-works/pi-codemode` with QuickJS is the first candidate.
Self-extending capabilities, such as the Eta `esmrunandkeep` tool, need a separate decision.

## Later decision

2026-12-06: [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) supersedes ADR-0007 and ADR-0010. `delegate` is a model-facing tool under item 1, and a cell cannot call it. Items 2 and 12 no longer cover orchestration, because a cell cannot wait for a worker across a restart.

2026-12-07: Every model works through code mode only. Item 14 no longer allows a model profile to expose work tools directly, and no evaluation reopens that option. The temporary `--tool-mode direct` switch and the saved tool mode of a thread are removed. The direct mode in [ADR-0023](0023-park-runs-for-user-questions.md) item 1, [ADR-0027](0027-share-thread-settings-updates.md), and [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md) item 1 no longer exists. A thread created in direct mode keeps its history and continues in code mode. The catalog drops the `tool_mode` column when it opens the database.

2026-12-25: The catalog no longer drops the `tool_mode` column, and the runbook that restored it for an older build is removed. Every release up to v0.3.0 drops the column. A database can still have it if no build that drops it has opened it, for example an old backup. New threads cannot be saved there until one of those releases has opened it once. To check a database, run `SELECT name FROM pragma_table_info('threads') WHERE name = 'tool_mode'`. No row means that the column is gone.

2026-12-25: The default yield time in item 8 no longer cuts a nested command wait short. Both defaults were 10 seconds, so a script and its command expired together. The model spent a request to collect a script that had just finished, and a command with a longer `yield_time_ms` was still cut at 10 seconds. A script without its own yield time now stays observed until it receives the result of its nested `exec_command` or `write_stdin` wait, plus one second. The extension ends four minutes after the observation starts. If the script printed text or an image that the model has not received, it ends 30 seconds after that output, or 30 seconds after the observation starts if the output was already waiting. With 10 seconds, three commands that each print their result kept only about half of the saved requests when the model set no waits. The first observation therefore always ends before the script reaches its own five-minute deadline. The next request usually arrives before a five-minute prompt cache expires, unless the previous response itself took about a minute or longer. The default cache lifetime for Claude is one hour. This relaxes the last invariant for the default only. An explicit yield time turns the extension off and keeps its cap of five minutes, and item 9 does not change. A flat 60-second default was rejected, because it holds scripts that wait for no command and still cuts longer waits. As a cost, text that a script prints between commands can reach the model up to 30 seconds later than before. A script that needs the model to see it sooner calls `yield_control()`. The code that applies the limit does not know the cache lifetime, because only the Claude provider reads it, so the four minutes are the same for every provider.

## References

- [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- Codex model catalog: [`codex-rs/models-manager/models.json` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/models-manager/models.json).
- Codex code mode tools: [`codex-rs/core/src/tools/code_mode` at `d67d903`](https://github.com/openai/codex/tree/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/tools/code_mode).
- Codex yield defaults: [`codex-rs/code-mode-protocol/src/runtime.rs` at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/code-mode-protocol/src/runtime.rs).
- pi code mode extension: [`packages/coding-agent/src/extensions/codemode` at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/src/extensions/codemode).
- Eta realm: [`packages/eta-harness/src/realm` at `c179359`](https://github.com/0xfe-project/eta/tree/c1793598b1920ab13b96bb31e4e6f4fb7a7936b5/packages/eta-harness/src/realm).

2026-12-16: [ADR-0071](0071-commit-cell-values-with-success.md) implements the previously deferred explicit thread storage. A fresh cell can read committed JSON values, not the heap or pending writes of another cell.
