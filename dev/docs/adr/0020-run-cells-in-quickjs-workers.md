# ADR-0020: Run cells in QuickJS workers

**Date:** 2026-12-03

**Status:** Accepted. The per-cell Bun worker lifetime is superseded by [ADR-0083](0083-pace-cell-worker-starts.md).

## Context

[ADR-0014](0014-work-through-code-mode.md) requires an isolated JavaScript runtime. A cell must yield while a nested tool call waits, and the agent loop must be able to stop a busy script. The event log needs the source line of each nested call. The model receives the completion value of the last expression.

## Decision

Add the MIT-licensed `quickjs-wasi` 3.6.2 dependency under [ADR-0001](0001-build-on-effect-and-effect-ui.md). Compile the WebAssembly module once per service and instantiate a new QuickJS context in a Bun Worker for each cell. Do not install a module loader, network APIs, filesystem APIs, or process APIs. Allow only `tools` and `text` to cross the boundary. Decode both directions of the worker protocol with Effect Schema.

Use QuickJS's async global evaluator for top-level `await` and the last expression. Capture the caller line in the worker before each nested tool call. Only the agent loop can invoke the tool registry. Yield stops observation, not the worker. Termination cancels pending nested calls and signals the QuickJS interrupt handler through a shared atomic flag. The worker shutdown path gives the worker up to 250 ms to acknowledge the interrupt. It then calls `terminate()` if the worker has not closed and waits up to another 250 ms for `close`. The host waits at most 500 ms per worker, with concurrent shutdown across a run's cells. These deadlines bound the worker wait, not nested tool cleanup, journal writes, or host scheduling.

## Evidence

Five alternating trials per candidate ran on an arm64 macOS host with 10 logical cores and Bun 1.4.6-canary.1. Each trial used a new Bun process. Numbers are median milliseconds with min-max in parentheses. Cold and warm time end at a verified trivial cell result. Cold includes WebAssembly compilation; warm reuses the compiled module but starts a new worker. The nested probe returned a known integer. Its resume segment starts at the host callback and ends when the host observes the result. The yield segment raced a 25 ms observation deadline against a held nested call, then released the call and collected its result. Busy-loop termination was requested after a nested call signalled entry; the probe observed logical interruption and actual worker exit separately.

| Probe | pi-codemode 1.8.0 | quickjs-wasi 3.6.2 in Bun Worker |
| --- | ---: | ---: |
| Cold cell | 23.95 (23.35-29.28) | 6.79 (6.64-6.88) |
| Warm cell | 11.96 (11.43-13.77) | 3.37 (3.31-3.56) |
| Cell with one nested round trip | 11.13 (10.73-13.34) | 3.39 (3.26-3.80) |
| Nested call resume segment | 0.77 (0.69-1.23) | 0.43 (0.41-0.46) |
| Yield with nested call pending | 26.09 (25.38-26.11) | 26.05 (25.65-26.06) |
| Busy-loop interruption observed | 0.08 (0.07-0.10) | 0.28 (0.24-0.30) |
| Busy-loop worker exited | 1.84 (1.07-1.90) | 1.09 (1.05-18.98) |
| 32 MiB allocation under 8 MiB cap | Rejected | Rejected |
| `fetch`, `Bun`, `process`, `require`, `import('node:fs')` | Globals absent; import failed | Globals absent; import failed |

These are prototype timings, not production latency or a claim about relative speed. Worker startup, runtime initialization, and adapter differences are combined. The large exit-time spread makes the worker-exit comparison inconclusive. The decision depends on both passing isolation, yield, and interruption, and on direct QuickJS reporting the needed data without rewriting source or exposing extra helpers.

## Alternatives considered

- **`@earendil-works/pi-codemode` 1.8.0.** This MIT-licensed package already manages a worker and uses the same QuickJS dependency. Its public tool-call message has no source line, and its async function body requires explicit `return` for the last value. It also exposes helpers beyond this change's scope.
- **Plain Bun Worker or `node:vm`.** A plain Bun Worker exposed `fetch`, `Bun`, `process`, `require`, and native module imports in the probe. Bun's `node:vm` `runInThisContext` exposed `fetch`, `Bun`, and `process`; Node documents that `node:vm` is not a security boundary. A worker or a context alone is not the guest capability boundary.

## Consequences

QuickJS can allocate up to 32 MiB per cell in production. Each thread has its own limits of eight live workers and 64 uncollected cells. The service stops cells after five minutes. Each nested call has a transport limit of 4 MiB plus 1 KiB per argument or result payload. Each cell has an 8 MiB aggregate journal budget for nested arguments and results, plus bounded metadata. Calls over the remaining argument budget do not run. If a result exceeds a budget after execution, the cell sees a warning that its tool may have run. Model-visible cell output also passes through the direct tool output cap. The QuickJS interrupt handler stops busy script execution. Bun may take longer to stop a native built-in that does not poll it. If `close` does not arrive before the deadline, the host detaches the worker's listeners, releases the slot, and records `workerShutdown: Abandoned`. The worker may still be running, but the agent loop no longer accepts its messages.

After its final message the worker detaches its message handler so Bun can exit without another task. The host still owns termination, confirmation of close, and the bounded fallback when a worker does not exit.

A cell belongs to one thread and one run. Persist the start before launching it. Persist the terminal status only after pending tool calls settle and the host releases the worker's slot. The worker either closed or was recorded as abandoned. If a provider failure leaves its run open, retain the cell and its run lock for the next attempt. A terminating wait waits for shutdown instead of yielding again. On restart, the agent loop marks unmatched starts as interrupted rather than replaying the script. The event log retains nested calls for the timeline; the model receives no nested arguments or results unless the script explicitly outputs them.

The model-facing catalog lists nested signatures and tool descriptions without repeating field annotations. Claude Code truncates long MCP tool descriptions when it builds the model request.

Thread store values through `store` and `load`, and tool convenience helpers from ADR-0014 items 11 and 12, are deferred. Direct work tools remain an explicit comparison profile. A live rename on each provider produced the exact expected files on the first patch attempt. Claude's two JSON `code` values included a multiline patch without an escaping error, but one run is not a comparison of edit error rates.

## Later decision

2026-12-09: Each nested signature in the catalog shows the value that a cell receives, such as `Promise<string>` or the fields of a command result, instead of `Promise<unknown>`. `defineTool` requires an output schema and infers the run result type from it, so a run that returns another type does not compile. Model-only definitions, such as `ask`, have no output schema. Object keys appear without quotes when they are identifiers. Command results no longer carry `chunk_id`, which no script read. The catalog fits the 4,096-byte description that Claude receives over MCP with no bytes to spare, so a new work tool must shorten it first.

## References

- [ADR-0014](0014-work-through-code-mode.md) and [ADR-0012](0012-run-the-agent-loop-item-by-item.md).
- [Codex code mode descriptions at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/code-mode-protocol/src/description.rs), Apache-2.0. The Harness tool descriptions adapt the documented interaction, not the implementation.
- [Codex `exec` grammar at `d67d903`](https://github.com/openai/codex/blob/d67d903b613126ac331b3e2ed27e9fb0b8d12fcd/codex-rs/core/src/tools/code_mode/execute_spec.rs).
- [`@earendil-works/pi-codemode` 1.8.0](https://www.npmjs.com/package/@earendil-works/pi-codemode/v/1.8.0), MIT. The prototype used the public APIs; production copies no source from pi.
- [`quickjs-wasi` 3.6.2](https://www.npmjs.com/package/quickjs-wasi/v/3.6.2), MIT. The package runs QuickJS-NG in WebAssembly.
- [Node.js `vm` security warning](https://nodejs.org/api/vm.html).

2026-12-16: The work tool catalog now sends the model an index of signatures. A cell can inspect the full declaration and field notes with `api(name)`. Listing names with `api()` stays in QuickJS. Exact help and ranked searches use a synchronous worker host function over shared catalog bytes. No server invocation or nested call event occurs. Only a script's explicit output reaches the model, as in [ADR-0014](0014-work-through-code-mode.md).

2026-12-28: [ADR-0130](0130-send-one-way-notices-between-threads.md) adds a third reason to yield a cell early: a notice from another thread, once every running call of the cell waits for a command. Work that is not such a wait finishes first.
