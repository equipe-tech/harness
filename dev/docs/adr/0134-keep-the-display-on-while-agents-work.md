# ADR-0134: Keep the display on while agents work

**Date:** 2026-12-29

**Status:** Accepted

**Amends:** item 3 of [ADR-0043](0043-hold-a-sleep-inhibitor-while-executions-run.md) and item 4 of [ADR-0122](0122-keep-the-machine-awake-for-background-waits.md)

## Context

The server prevents system sleep while agents work, but the display still turned off and the session could lock. A person who follows a run from across the room lost sight of it.

## Decision

The server holds a second inhibitor that keeps the display on while an execution runs.

1. On macOS it is `caffeinate -d -w <server pid>`. On Linux it is `systemd-inhibit --what=idle` around the same `tail` command.
2. It uses the grace of 60 seconds and the restart backoff of the system inhibitor.
3. A [background wait](0117-keep-background-waits-in-the-database.md) holds only the system inhibitor, because a watch can last seven days.
4. It has no setting.

## Alternatives considered

- **Add `-d` to the existing inhibitor.** A watch would keep the display on and the session unlocked for days.
- **Use the power blocker of Electron.** The server also runs without the desktop app.

## Consequences

The display uses power, and an unattended session does not lock on idle while an execution runs. Locking the screen by hand still works.

On Linux the lock stops the idle action of logind for every session of the machine, including `IdleAction=lock`. A desktop environment that blanks the display with its own timer can ignore it.

## References

- [`keep-awake.ts`](../../../apps/server/src/keep-awake.ts) holds both inhibitors.
- [n8n Werk `keep-awake.ts` at `b9ef943`](https://github.com/n8n-io/werk/blob/b9ef943ddd25a2ba56c6e187b63a6273bae310a9/apps/desktop/src/main/keep-awake.ts) (Apache-2.0), a design reference without copied code.
