# ADR-0039: Keep interface preferences in the browser

**Date:** 2026-12-08

**Status:** Accepted

## Context

The Settings design adds a theme choice, system notifications, and a completion sound. These preferences change only the interface of one browser. The server keeps threads, accounts, and quota, and the CLI never renders a theme or plays a sound.

The server policy allows scripts and styles only from the same origin, so the theme must apply through a document attribute and the stylesheet. A system notification requires the permission of the browser, and the browser can block it at any time.

## Decision

The web app keeps interface preferences in browser storage under one key. The server stores no interface preference.

1. `Preferences` holds the theme (`System`, `Light`, or `Dark`), the system notification switch, and the completion sound (`None`, `Chime`, or `Ping`).
2. The browser entry reads the preferences before it mounts the app and sets `data-theme` on the document root. A missing or invalid entry yields the defaults: Dark, no notifications, and no sound.
3. A change saves the whole record and applies a new theme at once.
4. The app announces a coordinator that reaches `Done`, `Failed`, or `Waiting` after the first clock tick of the page. It announces each status change of a thread once. Preview never announces a thread.
5. A system notification appears only when the browser grants the permission and the page is out of view. The switch shows off while the browser blocks notifications, and the page offers the browser prompt.

## Invariants

- No interface preference reaches the server or the thread history.
- A worker thread never causes an announcement.
- The theme applies before the first render of the app.

## Alternatives considered

- **Store preferences in the thread database.** Every browser would share one theme and one sound, and the server would own state that it never reads.
- **Follow only the system theme.** The design offers an explicit Light and Dark choice.

## Consequences

Each browser and profile keeps its own preferences. Clearing site data restores the defaults.

A closed page never announces a thread, because the browser announces only while the app runs.

## References

- [Preferences](../../../apps/web/src/settings/preferences.ts) and [thread alerts](../../../apps/web/src/settings/thread-alerts.ts).
- [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md) and [ADR-0038](0038-delete-threads-permanently.md) for the Threads area.
