# Harness file tools

[ADR-0019](../../dev/docs/adr/0019-run-tools-without-approvals-or-a-sandbox.md) defines the tool execution policy.

Register `read` from `@harness/tools/read` and the result of `makeApplyPatch` from `@harness/tools/apply-patch` in `ToolRegistry`. Use `Layer.effect(ToolRegistry, makeApplyPatch.pipe(Effect.map((applyPatch) => ToolRegistry.make([read, applyPatch]))))` and provide `FileMutationLocks.layer` from `@harness/tools/file-mutation-locks` once for all threads in the process. Supply `ToolWorkingDirectory` and `ToolOutputSpill` at the agent loop boundary. Both file tools accept paths relative to the thread's working directory or absolute paths. Neither tool is sandboxed.

## File access and output

- `read` returns at most 2,000 lines and 50 KiB. When it omits lines, it names the next offset. If a line does not fit, the tool names the line and, when available, the offset after it. `read` never relies on a spill file to continue.
- `apply_patch` stages changes before modifying targets. It plans all operations before staging and rolls back earlier changes if a later installation fails. The same `FileMutationLocks` service serializes patches to overlapping resolved file paths. The lock does not cover commands, `read` in another run, or external processes.
- A successful patch can update different files at different times. A process crash can leave partial changes and `.harness-patch-*` staging directories beside targets or in an existing ancestor of a new directory. Inspect their `old` backups before deleting them. A rollback error reports retained backups. Replacement uses new filesystem entries and does not preserve hard-link identity.
- The direct response runner projects oversized text results with `ToolOutputSpill.layer(parent)`. The default parent is the OS temp directory. One private `harness-tool-output-*` directory per layer instance groups files by thread, with the call ID in each filename. The operator owns cleanup: remove that thread's spill directory when its history no longer needs the files, or let the OS temp retention policy purge it. A failed spill still returns the original outcome status and a bounded preview. Structured content is preserved. Nested callers can omit the projection and receive the full result.

## Codex conformance

Harness takes a JSON `input` argument, as in the [older Codex JSON tool](https://github.com/openai/codex/blob/rust-v0.80.0/codex-rs/core/src/tools/handlers/apply_patch.rs#L279-L287). The pinned Codex release exposes a freeform tool instead.

| Behavior | Harness |
| --- | --- |
| Upstream scenarios, including CRLF and mixed endings in 023 and 024 | Matches the expected bytes except in scenario 015. |
| Scenario 015, a late validation failure | Touches no targets. Codex leaves the first added file. |
| Move to the same source path | Rejects without changes. Codex reports success and removes the source. |
| Delete a file and then add a child under its former path | Matches Codex. |
| Valid UTF-8 with NUL bytes | Matches Codex. Updates reject invalid UTF-8. |
| Whitespace around chunks and lone CR | Matches the pinned binary: a blank update line is context, as is a space-prefixed whitespace line. The patch transport splits on LF or CRLF. In the source file, lone CR is a line ending. |

## Attribution

The adapted Apache-2.0 material is `src/codex-patch/patch-parser.ts`, `src/codex-patch/patch-text.ts`, `src/codex-patch/fixtures/scenarios/`, and the tool description in `src/apply-patch.ts`. They derive from [`BeautyyuYanli/codex-apply-patch` at `5c17debe91d1123e2fc74ff1976186d01cb5689f`](https://github.com/BeautyyuYanli/codex-apply-patch/tree/5c17debe91d1123e2fc74ff1976186d01cb5689f), which pins [OpenAI Codex `ab8f7b6`](https://github.com/openai/codex/tree/ab8f7b69143d462f0b57403f3d1ae8637613754c). The license and notice are in `src/codex-patch/`. Harness does not port the Rust CLI, streaming parser interface, or Codex environment routing.

The `read` range and truncation behavior and the per-file write ordering follow [pi at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a). See `LICENSE.pi` for pi's MIT license.
