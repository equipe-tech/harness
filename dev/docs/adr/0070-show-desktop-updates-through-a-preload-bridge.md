# ADR-0070: Show desktop updates through a preload bridge

**Date:** 2026-12-15

**Status:** Accepted

## Context

The desktop app downloads stable releases in the Electron main process. Until now it reported a finished download only through a modal native dialog. Choosing Later hid the update from automatic checks, so it came back only through **Help > Check for Updates**. The web app had no way to show progress, release notes, a failed install, or a restart action, because [ADR-0061](0061-open-the-web-app-in-electron.md) opens the workspace without a preload bridge.

Restarting stops runs on a server that this window owns. The main process cannot count those runs. The browser can, through `GetServerStatus`.

## Decision

1. The main process owns one update state: `Idle`, `Checking`, `Current`, `Downloading` with a percentage, `Ready`, or `Failed`. The state also carries the offered version, its release notes as plain text, the release page, the failed step, and a version that did not apply after the last restart. The schema lives in `@harness/contracts/desktop-update`.
2. Packaged windows load a sandboxed preload. It exposes only `harnessDesktop.updates` with `read`, `check`, `install`, and `subscribe`. It exposes no Node, Electron, or IPC object.
3. The main process answers only the workspace main frame of its own window on the paired origin. It pushes each state change to that frame. The browser decodes every value and shows no update controls when the bridge is absent.
4. Automatic checks never open a dialog. A failed automatic check keeps the previous state. A check from the window or menu reports its failure. Automatic checks still skip a version that is ready.
5. The browser can only request the install of the version it shows and pass the active run count. The main process always asks for native confirmation, with Later as the default when this window owns the server. The prompt repeats a nonzero count from the workspace but never claims that no runs are active, and it states that runs continue on a separate server. Confirmation applies only to the active workspace connection. A replacement connection requires a new prompt even if server ownership stays the same.
6. Before restarting, the main process records the current and target versions in the profile directory. On the next launch it reads and removes the record. If the app still runs the original version, the state reports that the target did not apply.

## Alternatives considered

- **Intercept `harness-update:` links and push state with `executeJavaScript`.** It would avoid the preload, but injects code into the page and has no typed reply for an install request.
- **Keep updates in the main process only.** Native notifications and menu labels cannot show progress or release notes next to the workspace, and the main process cannot count runs.
- **Serve update state through the local server.** A separately started server would report the state of whichever desktop app last connected, and browsers outside the desktop would offer an install they cannot perform.

## Consequences

The renderer can read the update state and request a check or an install. It cannot choose a feed, a version, or skip the confirmation. Development windows and smoke runs have no preload and show no update controls. An install that applies but fails to start the new version is not detected. Release notes are reduced to text, so links inside them are not clickable.

## References

- [ADR-0061](0061-open-the-web-app-in-electron.md) and [ADR-0066](0066-run-the-local-server-as-an-optional-user-service.md).
- [Update owner](../../../apps/desktop/src/update.ts), [state machine](../../../apps/desktop/src/stable-update.ts), [preload](../../../apps/desktop/src/preload.ts), and [browser bridge](../../../apps/web/src/desktop-updates.ts).
- The state shape, the sidebar indicator, and the install record follow [T3 Code at 34198f8](https://github.com/pingdotgg/t3code/tree/34198f8d8eebb9fc38a6a11365023833d17549e2) and [Orca at 5d41bce](https://github.com/stablyai/orca/tree/5d41bcebd1016361f441ed6d8b376d6f9186dd1a), both MIT. No code was copied.
