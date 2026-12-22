# ADR-0077: Pin stable Bun and compile the local server on demand

**Date:** 2026-12-18

**Status:** Accepted. [ADR-0097](0097-ship-the-desktop-server-as-an-executable.md) amends item 5 for desktop packaging.

## Context

[ADR-0002](0002-use-bun-and-shared-oxlint-presets.md) adopted Bun and shared Oxlint presets while the checks required a canary. CI could install a different revision from the one developers used. Bun 1.5 includes the checks in the stable release and can compile the server and its workers ahead of time.

The local server needs SQLite workers, the QuickJS module, the browser client and a verified search binary. The application must find them when launched from any working directory.

## Decision

Use one stable Bun release for development, CI and packaging. Support an opt-in native build of the CLI and local server.

1. Pin the exact release in [package.json](../../../package.json) and match its TypeScript declarations. The [setup action](../../../.github/actions/setup/action.yml) reads the same pin.
2. Keep the shared lint presets and `bun lint --type-aware --type-check` from ADR-0002. Add a local rule only for an observed defect that the presets miss.
3. [Compile the CLI](../../../apps/cli/scripts/compile-native.ts) with its server command on the target platform. Include both workers as explicit entry points. Embed the QuickJS module, preview image and the [browser client](../../../apps/server/scripts/browser-client.ts) that the desktop build also stages.
4. Keep ripgrep executable on disk next to the server under `runtime/`. [Verify its platform checksum](../../../packages/tools/src/ripgrep-binary.ts) when staging it and before use. Add only a private copy of the verified binary to the native command environment so sibling files in `runtime/` stay off the shell search path.
5. Keep the source entry points and desktop packaging available independently. The native server uses the same ownership lock, RPC endpoints, event log and per-cell isolation. A [service registration](../../../apps/server/src/service-manager.ts) from the native CLI starts the executable directly with `server --quiet`.

## Alternatives considered

- **Keep CI on the latest canary.** A toolchain change could alter a check or a packaged runtime without a repository change.
- **Compile every distribution ahead of time.** Bun marks the compiler experimental. Desktop service installation and updates also depend on the packaged executable and script paths.

## Consequences

The native executable must be rebuilt after source or client changes and distributed with its runtime directory. The compiler targets the build host. The source server remains available for development and for platforms without compiler support.

## References

- [Bun 1.5 release notes](https://bun.com/blog/bun-v1.5)
- [ADR-0003](0003-run-agents-through-one-local-server.md)
- [ADR-0020](0020-run-cells-in-quickjs-workers.md)
