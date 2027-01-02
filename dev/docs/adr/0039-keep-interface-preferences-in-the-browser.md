# ADR-0039: Keep interface preferences in the browser

**Date:** 2026-12-08

**Status:** Accepted

## Context

The Settings design adds a theme choice, system notifications, and a completion sound. These preferences change only the interface of one browser. The server keeps threads, accounts, and quota, and the CLI never renders a theme or plays a sound.

The server policy allows scripts and styles only from the same origin, so the theme must apply through a document attribute and the stylesheet. A system notification requires the permission of the browser, and the browser can block it at any time.

## Decision

The web app keeps interface preferences in browser storage under one key. The server stores no interface preference.

1. `Preferences` holds the theme (`System`, `Light`, or `Dark`), the system notification switch, the completion sound (`None`, `Chime`, or `Ping`), and the New chat background settings. A stored record without background settings decodes with the default background.
2. The background image lives under its own storage key as a JPEG data URL, at most 2560 pixels on its longest edge. The app shows it through an object URL. The server policy adds `img-src 'self' blob:` and still loads no remote image.
3. The browser entry reads the preferences and the background image before it mounts the app and sets `data-theme` on the document root. A missing or invalid entry yields the defaults: Dark, no notifications, and no sound.
4. A change saves the whole record and applies a new theme at once.
5. The app announces a coordinator that reaches `Done`, `Failed`, or `Waiting` after the first clock tick of the page. It announces each status change of a thread once. Preview never announces a thread.
6. A system notification appears only when the browser grants the permission and the page is out of view. The switch shows off while the browser blocks notifications, and the page offers the browser prompt.

## Invariants

- No interface preference reaches the server or the thread history.
- A worker thread never causes an announcement.
- The theme applies before the first render of the app.

## Alternatives considered

- **Store preferences in the thread database.** Every browser would share one theme and one sound, and the server would own state that it never reads.
- **Follow only the system theme.** The design offers an explicit Light and Dark choice.

## Consequences

Each browser and profile keeps its own preferences. Clearing site data restores the defaults. A background image that the browser storage quota cannot hold fails with a message, and the previous image stays.

A closed page never announces a thread, because the browser announces only while the app runs.

## References

- [Preferences](../../../apps/web/src/settings/preferences.ts), [background image](../../../apps/web/src/settings/background-image.ts), and [thread alerts](../../../apps/web/src/settings/thread-alerts.ts).
- [ADR-0037](0037-archive-threads-and-reclaim-their-worktrees.md) and [ADR-0038](0038-delete-threads-permanently.md) for the Threads area.

## Notes

- 2026-12-10: [ADR-0054](0054-preview-github-links-through-the-gh-cli.md) adds `https://avatars.githubusercontent.com` to `img-src` for GitHub avatars. The background image still never leaves the browser.
- 2026-12-12: The [browser entry](../../../apps/web/src/main.ts) still applies the theme before mounting. It loads the saved background image after the first paint, independently of the workspace connection.
- 2026-12-17: The [shell layout](../../../apps/web/src/workspace/shell-layout.ts) keeps the sidebar width, the sidebar collapse, and the worker panel width under its own storage key. Each resize that ends, toggle, or keyboard step saves only its own fields, merged into the stored record under a cross-tab lock. The app restores the layout with clamped widths before mounting.
- 2026-12-23: The shell layout also keeps the choice between a side-by-side and a unified diff.
- 2026-12-24: [Completion sounds](../../../apps/web/src/settings/completion-sound.ts) use bundled recordings. Existing `Chime` and `Ping` selections play Pulse and Signal. Glass, Felt, and Wire use `harness/completion-sound` alongside `Chime` in the shared preferences so older tabs can still read and edit the record. The default remains `None`.
- 2027-01-01: The shell layout also keeps the folded projects and thread groups of the sidebar and its open Snoozed and Completed shelves.
