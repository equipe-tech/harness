# ADR-0061: Open the web app in Electron

**Date:** 2026-12-14

**Status:** Accepted

## Context

The Effect UI client uses HTML, browser storage, and DOM APIs. A desktop window needs to show the same workspace and share the server with the browser and CLI without creating another execution path.

## Decision

Use Electron as a desktop host for the existing web app. Keep Bun as the server runtime and Effect UI as the only UI framework.

1. The desktop command explicitly starts the local server under its existing database lock. If another server owns the database, request a pairing link through its private socket instead. Do not guess a port or attach after an unrelated startup failure.
2. Pass the one-time pairing link to Electron over standard input, not in the command line or environment. Never pass the CLI access token to Electron.
3. Open one sandboxed window per database profile. Keep Node integration off and context isolation on. Use the existing browser session and RPC surfaces without a preload bridge.
4. Restrict navigation and redirects to the paired origin. Deny new windows. Open external HTTP and HTTPS links that request a new window in the system browser.
5. Close the server scope on Electron exit only if this launcher acquired the lock.

## Alternatives considered

- **System WebView.** It would avoid shipping Chromium but require testing the editor and virtualized timeline against different browser engines on each platform.
- **Native renderer.** The editor and other HTML components would need native equivalents before they could share the desktop client.

## Consequences

The first desktop launch downloads Chromium with Electron. Browser-only development and tests do not need the Electron binary. The desktop profile keeps preferences separate from the user's browser. Quitting interrupts runs on a desktop-owned server. Users who want runs to outlive the window can start the server separately.

## References

- [ADR-0001](0001-build-on-effect-and-effect-ui.md), [ADR-0003](0003-run-agents-through-one-local-server.md), and [ADR-0042](0042-pair-the-browser-with-a-one-time-link.md).
- [Bun launcher](../../../apps/desktop/src/launch.ts), [Electron window](../../../apps/desktop/src/main.ts), and [server ownership](../../../apps/server/src/local-server.ts).
- [Electron security guidance at v45.6.1](https://github.com/electron/electron/blob/v45.6.1/docs/tutorial/security.md).
