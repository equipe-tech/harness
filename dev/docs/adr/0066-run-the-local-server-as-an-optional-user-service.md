# ADR-0066: Run the local server as an optional user service

**Date:** 2026-12-14

**Status:** Accepted

## Context

Users want to close a window without interrupting an agent and to keep runs active after quitting the desktop app without leaving a terminal open. These are different lifetimes. Starting a second server would conflict with the database owner.

## Decision

Keep the macOS app alive when its window closes. Offer an explicit user service for work that must outlive the app. This extends [ADR-0061](0061-open-the-web-app-in-electron.md) and amends item 9 of [ADR-0003](0003-run-agents-through-one-local-server.md) for service management only.

1. On macOS, hide the window on close and restore it on activation. On Linux, close the app with its window. Quitting still releases only a desktop-owned server.
2. Only an explicit CLI command or a confirmed desktop action registers the server with launchd or the systemd user manager. Scope the registration to the canonical database path. Ordinary CLI requests never start a server.
3. Run the same server without printing a pairing link. Keep its database lock, private socket, state publication, and shutdown path. The desktop app attaches to a running service as it would to a foreground server.
4. Compare the manager's process ID with the server's published process ID before reporting readiness. Never stop an unrelated database owner to take over its work.
5. Expose read-only diagnostics to authenticated clients. Keep service writes outside the web RPC. The desktop accepts a fixed action from the paired main frame, requires native confirmation and asks its Bun host to perform the change and reconnect.

## Alternatives considered

- **Detach a child on desktop exit.** This gives the user no persistent startup policy or reliable way to manage that process after the parent exits.
- **Install a service on first launch.** A background process with the user's tool permissions should require an explicit choice.

## Consequences

The service needs the installing CLI checkout or desktop installation and its Bun executable to stay available. The desktop does not register services from temporary AppImage mounts. A service restart interrupts active runs. A restart of the server does not resume every interrupted run.

## References

- [Service lifecycle](../../../apps/server/src/service-lifecycle.ts), [platform registrations](../../../apps/server/src/service-manager.ts), and [desktop lifecycle](../../../apps/desktop/src/main.ts).
- T3 Code at `93b0187`: [desktop lifecycle](https://github.com/pingdotgg/t3code/blob/93b0187137db87e2678584cf9e8469d2bae94897/apps/desktop/src/app/DesktopLifecycle.ts#L301-L320) and [background service](https://github.com/pingdotgg/t3code/blob/93b0187137db87e2678584cf9e8469d2bae94897/docs/user/background-service.md).
