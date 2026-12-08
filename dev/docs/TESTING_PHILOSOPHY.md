# Testing philosophy

A test exists to detect a meaningful behavior defect at the boundary that owns it.
Before adding or retaining one, name the defect, its impact, and the assertion that detects it.
Optimize detected defects per unit of recurring cost, not test count or line coverage.
The [testing skill](../../.agents/skills/testing/SKILL.md) defines the agent workflow.

## Core principles

- Assert observable outcomes: returned values, typed errors, persisted state, emitted events, or rendered state.
- Name tests in the present tense. State the behavior directly, without "should".
- Compare errors by tag, code, reason, or status, not by message text, unless the message is the contract.
- Test intent, not product copy or appearance.
- Use minimal, unique data. Each test must pass alone and in any order.
- Confirm mutations through a second public read.
- Never skip, loosen, or delete a failing test to get green. Fix the cause or report the blocked check.
- Check collected counts. Zero collected tests is a failure, not a successful selection.

## Thin and fat units

Classify each changed unit before writing test code. Split mixed units into their logic and wiring.

| Kind | Contains | Proof |
| --- | --- | --- |
| Fat | Decisions, invariants, calculations, meaningful errors, state transitions, retries, or idempotency | Focused tests for meaningful risks at the owning boundary |
| Thin | Pass-through, wiring, or composition without a decision | A caller's meaningful test, not a test of the pass-through alone |

## Test layers

Every suite runs on `bun test` and imports its API from `bun:test`.
Choose the cheapest layer that still crosses the boundary the behavior depends on.

| Layer | Tool | Proves |
| --- | --- | --- |
| Pure decision | A plain test of the function | Calculations, parsing, and invariants without I/O |
| Service | The service through its Layer, with controlled dependencies | Typed failures, resource handling, and composition |
| Component update | `Story` from `effect/ui/testing` | Messages, Model changes, issued Commands, and emitted events |
| Component view | `HtmlScene` from `effect/ui/html/testing` | What a user sees and does through the real view, queried by role |
| Mounted tree | `HtmlPlay` on `TestHost` | Real Commands over test Layers and time moved with `TestClock` |

Write mostly Stories and Scenes, and a few Plays. The [Effect UI testing guide](best_practices/effect-ui.md#testing) lists the references.

## Doubles

Never mock modules. `landmines/no-test-doubles` rejects module mocks, stubbed globals, and patched prototypes.
Inject Effect Layers, faithful in-memory implementations, or fakes at external provider boundaries instead.
Use a spy only when the call itself is the behavior.
Do not replace the owner under test with a fake and call the result integration proof.

## Time and concurrency

Treat time as data. Prove the state after a deadline, not that the machine waited long enough.

[`bunfig.toml`](../../bunfig.toml) loads [`dev/scripts/test-timeout.ts`](../scripts/test-timeout.ts) to set a 40-second default for Bun tests and hooks. Use one 30-second `Effect.timeout` for the full Effect scenario in a hook or test. Compose sequential phases before running them so time remains for cleanup before Bun times out. Keep deadlines that the test asserts separate from the guard.

- Use `TestClock` from `effect/testing` for decisions that read the Effect clock or run `Schedule` and `Effect.sleep`.
- Pass explicit instants when the service accepts them.
- Force interleavings with `Deferred` gates, not fixed sleeps.
- Assert the final invariant in a race and accept every loser outcome that the contract allows.
- Start processes and runtimes in `beforeAll`, record their results, and keep only assertions in the test body.
- A stub process writes every file that the test reads before it prints the output that the test waits for.
- Pass an explicit locale and time zone to each formatter under test. Never depend on the host settings.

`landmines` enforces the statically checkable parts in test files: fixed sleeps, flake masking, elapsed-time bounds, conditional expectations, cold starts, and unsignaled polls.
The root configuration also rejects `Bun.sleep` and `Schedule.spaced` in test and fixture files. A `*.test-utils.ts` module can use `Schedule.spaced`.

## Test anti-patterns

Reject tests and fixtures that:

- Compute expected outputs through production code or reimplement production logic as the oracle.
- Assemble internal pieces instead of calling the real owning entrypoint.
- Make vacuous assertions, such as `expect(true)`, a bare `toBeDefined()`, or an unargumented `toThrow()`.
- Branch inside a parameterized body instead of one focused case per distinct behavior.
- Copy inventories, registries, or exact counts, pin constants or defaults, or test third-party library behavior.
- Add test-only production exports or test-only globals. [`unimported.ts`](../scripts/unimported.ts) rejects an export that only tests use and its own module never calls.
- Count internal work or assert wall-clock timing.

## Prove that a test can fail

For critical fat rules, temporarily inject a defect and run only the relevant tests.
Invert a condition, change a limit, or remove an effect. Confirm failure for the expected reason.
Save the current file first, restore it even after failure, and use `cmp` to confirm byte-for-byte restoration.
A surviving mutant is a coverage gap. Never leave the mutation in the diff.

## Failure ledger

Record every test failure that a pull request fixes under `Fixed test failures` in its body.
Give each failure one class:

| Class | Meaning |
| --- | --- |
| Caught regression | Behavior broke, and the fix changed product or tooling code. |
| Change detector | Behavior stayed correct. The test failed only because an implementation detail changed. |
| Test defect | The harness, order, or environment failed, and the fix changed only the test. |

Remove a test file only when each of its logged failures is a change detector and none caught a regression.

## The pull request table

For behavior changes, record each changed unit:

| Changed unit | Thin or fat | Covered by | Verified behavior |
| --- | --- | --- | --- |
| Reference pinning | Fat | `dev/scripts/agent-repos.test.ts` > `refuses to move a checkout with local changes` | A dirty reference keeps its commit and the sync fails |

A row without a file and test title is uncovered by automated tests. Record manual evidence separately and name any remaining gap.
