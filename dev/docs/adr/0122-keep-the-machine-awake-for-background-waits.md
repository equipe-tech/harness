# ADR-0122: Keep the machine awake for background waits

**Date:** 2026-12-27

**Status:** Accepted

**Amends:** items 1 to 3 of [ADR-0043](0043-hold-a-sleep-inhibitor-while-executions-run.md), and the rejected alternative "Keep the machine awake for a wait" in [ADR-0117](0117-keep-background-waits-in-the-database.md)

## Context

Harness tells a coordinator to end its run while a long command or a watch goes on. The sleep inhibitor counted only executions, so it stopped 60 seconds after such a run. macOS then slept within seconds, and the command and the checks stopped until the machine woke. The normal way to wait was the one that let the machine sleep.

`caffeinate -i` prevents only idle sleep. `caffeinate -s` also requests an assertion against system sleep, which macOS honors only on AC power.

## Decision

The server holds the inhibitor while an execution runs or a [background wait](0117-keep-background-waits-in-the-database.md) can still continue its thread.

1. A wait counts when its row is ready, its thread is not archived, and the [deciding run](0129-wake-the-sender-of-a-thread-request.md#the-wake) of the thread ended successfully. A wait behind a deciding run that failed, was cancelled or is paused does not count, because nothing continues it without the user. Queued input also blocks a wait, unless its own follow-up is already queued. After an account change, input that was queued before it blocks the wait in every case.
2. A run holds the machine without a read. While no run is active, the server reads the rows at once, after a workspace change, and once a minute. A read that fails logs a warning and keeps the last answer until the next read.
3. The grace of 60 seconds starts when no execution runs and a read made after the last one finds no such wait.
4. On macOS the inhibitor is `caffeinate -i -s -w <server pid>`.

Commands with completion `notify` or `silent` still do not count, so a development server does not hold the machine.

## Alternatives considered

- **Count only commands and leave watches out.** A thread that waits for a deploy or for the checks of a pull request would still stop when the machine sleeps.
- **Count every row.** A wait behind a failed run can stay until the user acts, and it would hold the machine for nothing.
- **Turn off system sleep with `pmset disablesleep`.** It needs administrator rights, applies to the whole system, and survives a crash of the server. A closed laptop on battery could overheat or drain.

## Consequences

A machine stays awake through a background wait. A watch can last seven days, and it holds the machine for that time, also on battery. Cancelling the watch releases it.

On macOS, closing the lid on battery still sleeps the machine, and so does an empty battery. On AC power the `-s` assertion asks macOS to stay awake. The hold on Linux covers the same waits, so logind also refuses a Sleep request during them.

## References

- [`continuable-waits.ts`](../../../apps/server/src/continuable-waits.ts) reads the waits, and [`keep-awake.ts`](../../../apps/server/src/keep-awake.ts) holds the inhibitor.
- [n8n Werk `keep-awake.ts` at `1165cc5`](https://github.com/n8n-io/werk/blob/1165cc5365f63af56acb604002070c21c7f41f02/apps/desktop/src/main/keep-awake.ts) (Apache-2.0), a design reference for `-s`, without copied code.
