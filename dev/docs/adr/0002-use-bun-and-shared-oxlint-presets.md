# ADR-0002: Use Bun and shared Oxlint presets for the toolchain

**Date:** 2026-12-02

**Status:** Superseded by [ADR-0077](0077-pin-stable-bun-and-compile-the-local-server.md)

## Context

`equipe-tech/serra-corretora` uses Bun to install, run, format, lint, type check, and test.
Its lint policy vendors third-party Oxlint plugins and maintains a large set of local rules under `tools/oxlint/`.
The harness needs the same guarantees with less maintained tooling.
`@cloudflare/oxlint-config` and `@interfere/landmines` publish comparable rules as npm packages.

## Decision

The harness uses Bun canary as its runtime and toolchain, and its lint policy extends shared presets from npm.

1. `packageManager` pins the Bun canary build. `bun lint`, `bun fmt`, and `bun check` require a canary build.
2. [`oxlint.config.ts`](../../../oxlint.config.ts) extends `@cloudflare/oxlint-config` and registers `@interfere/landmines` as a JavaScript plugin.
3. `bun lint --type-aware --type-check` runs lint and type checks in one pass. The repository installs no ESLint, Prettier, `oxlint`, or `tsrs` binary.
4. The repository vendors no plugin source. Preset updates arrive through the lockfile.
5. A local rule is added only when no preset covers a defect that the team has observed.

## Alternatives considered

- **Vendor plugins and local rules, as in Serra.** Every upstream fix requires a manual copy, and the local rules need their own tests.
- **Standalone `oxlint` with `tsrs`.** The Cloudflare preset documents this setup, but it adds two binaries that Bun already replaces.
- **ESLint and Prettier.** They are slower and duplicate what Bun provides.

## Consequences

The lint policy changes when a preset releases a new version, so each update needs a review of the new rules.
`bun lint` implements the Oxlint configuration format natively and can reject an option that Oxlint accepts. The [lint policy](../best_practices/lint-policy.md) records each workaround.
If `bun lint` diverges from Oxlint in a way that a workaround cannot cover, standalone `oxlint` with `tsrs` is the fallback.
CI installs the latest Bun canary, which can differ from the local pin.

## References

- [ADR-0001](0001-build-on-effect-and-effect-ui.md).
- [Tooling](../TOOLING.md) and [lint policy](../best_practices/lint-policy.md).
- [`@cloudflare/oxlint-config` 0.2.0](https://github.com/cloudflare/oxlint-config) and [`@interfere/landmines` 0.4.0](https://github.com/interfere-inc/landmines).
