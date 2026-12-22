# ADR-0097: Ship the desktop server as an executable

**Date:** 2026-12-22

**Status:** Accepted

**Amends:** Item 5 of [ADR-0077](0077-pin-stable-bun-and-compile-the-local-server.md) for desktop packaging, and its rejection of ahead-of-time compilation for every distribution.

## Context

The desktop app shipped the Bun executable next to a JavaScript server. The runtime compiled that code in memory in each of its threads, so the server held more memory than the same code compiled ahead of time.

[ADR-0077](0077-pin-stable-bun-and-compile-the-local-server.md) kept this form for two reasons. The compiler is experimental, and an installed user service depends on the packaged executable and script paths. The native CLI since established the compiled form of the same server. The service paths remain a constraint: launchd or systemd can start an old registration at login, before the desktop app opens and can offer a restart.

The packaged `runtime/` directory also preceded the user's `PATH` in agent commands. The bundled Bun therefore replaced the user's `bun`.

## Decision

Ship the desktop server as one executable, `harness-server`, compiled ahead of time on each release runner.

1. The [packager](../../../apps/desktop/scripts/package-desktop.ts) and the native CLI share one [compile step](../../../apps/server/scripts/compile-executable.ts). It embeds both workers, QuickJS and the browser client.
2. Stage and sign ripgrep before compilation. Compile the digest of the staged file into the server. Electron Builder then signs the server with the app's entitlements. Nothing changes the executable after signing.
3. Keep `runtime/bun` as a link to the server. The [sidecar](../../../apps/desktop/src/sidecar-session.ts) accepts the arguments that earlier versions registered, with the script path of its own installation, and refuses other Bun commands. It compares the installation directory by file identity, so a symlinked path still matches.
4. Keep registering [that same command](../../../apps/server/src/service-manager.ts), `runtime/bun` with `server/server.js`. It is the stable service entry point of an installation. An update needs no rewrite, and a release that reverts to the Bun runtime can still start the service.
5. Keep the bundled workers and QuickJS under `server/`. A service from an earlier version reads them from disk when it starts a worker after an update replaces the app.
6. Put only `runtime/search` on the path of agent commands. It holds a link to the verified ripgrep, so search works when the temporary directory forbids execution. The desktop app no longer supplies `bun` to commands.

## Alternatives considered

- **Register `harness-server` directly.** A reverted release would not contain that path, so the service could not start. An old registration would also need a rewrite or a second accepted command.
- **Copy ripgrep to a private temporary directory, as the native CLI does.** A temporary directory mounted with `noexec` would hide search from shell commands.
- **Name the executable `runtime/bun`.** This needs no link but hides what the file is.
- **Keep Bun beside the executable.** This preserves the old path without argument handling, but adds a second runtime of about 140 MB to every installation.
- **Compile without ahead-of-time code.** The executable has a similar size but still compiles JavaScript in memory.

## Consequences

Each release runner compiles its own server, so a compiler failure on one platform blocks the release. The download does not get smaller, because the runtime accounts for most of the executable. An agent command that needs `bun` must find it on the user's `PATH`.

Between an update and the service restart, a service from an earlier version can still resolve `bun` to the link. That command fails instead of running.

The link and the accepted arguments are permanent parts of the package layout. The files under `server/` must remain while an installation can update from a version that reads them. The process list shows the service as `runtime/bun`.

## References

- [ADR-0061](0061-open-the-web-app-in-electron.md)
- [ADR-0066](0066-run-the-local-server-as-an-optional-user-service.md)
- [Bun 1.5 release notes](https://bun.com/blog/bun-v1.5)
