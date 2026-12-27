# ADR-0121: Flush drafts before desktop teardown

**Date:** 2026-12-26

**Status:** Accepted

## Context

Electron can close the workspace before the browser's half-second autosave runs. A New chat write can also be waiting for a Web Lock when the window closes. The renderer owns the editor, the draft queues and the session that may write to storage.

## Decision

Have Electron ask the workspace to finish saving drafts before it destroys or replaces the page. This extends the sandboxed preload in [ADR-0070](0070-show-desktop-updates-through-a-preload-bridge.md) to development windows as well as packaged windows. Development windows still have no update controls.

1. The main process sends a one-use reply port to the paired workspace main frame. The preload exposes only a callback registration for this operation. The main process never receives draft contents. The port stays in the isolated preload, which releases it on reply or timeout. A pairing page without a mounted editor returns no result.
2. The renderer sends dirty drafts through the same commands as autosave, waits for storage results and drains edits made during those writes. The result reports whether the latest write for each draft succeeded. A flush does not submit input or wait for network delivery.
3. The main process asks Chromium to flush DOM storage and proceeds even on failure or after two seconds without a reply. A normal macOS close still hides the window and leaves the renderer alive.

## Alternatives considered

- **Save every edit synchronously.** This moves serialization and storage onto the input path and cannot wait for a Web Lock.
- **Save during page unload.** The page can disappear before a queued write finishes.
- **Copy drafts into the desktop profile separately.** A second store would need its own session isolation, conflict handling and outbox recovery.

## Consequences

Normal quit and restart can wait briefly for local storage. A failed write, a stalled renderer or abrupt process termination can still lose edits. The storage format and browser-only autosave behavior do not change.

## References

- [Desktop lifecycle](../../../apps/desktop/src/main.ts), [preload](../../../apps/desktop/src/preload.ts) and [draft saves](../../../apps/web/src/app-saved-drafts.ts).
- [ADR-0061](0061-open-the-web-app-in-electron.md) and [ADR-0066](0066-run-the-local-server-as-an-optional-user-service.md).
