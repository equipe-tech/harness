# ADR-0001: Build on Effect v4 and Effect UI

**Date:** 2026-12-02

**Status:** Accepted

## Context

The harness repository starts without application code.
The team already builds backends on Effect v4 in `equipe-tech/serra-corretora`, where the web uses React with TanStack Router and Query.
That split gives the backend and the web two models for state, failures, dependencies, and concurrency.
Effect 4.2.0 ships Effect UI inside the `effect` package, so one dependency covers services and interfaces.

## Decision

The harness builds on Effect v4 as its only application dependency, and Effect UI renders its interfaces.

1. The root catalog pins `effect` to an exact version. Apps and packages reference it with `catalog:`.
2. Interfaces use `effect/ui`, `effect/ui/html`, and `effect/ui/kit`. The repository adds no React or other UI framework.
3. Component tests use `effect/ui/testing` and `effect/ui/html/testing`.
4. [`repos.json`](../../../repos.json) pins the Effect source at the catalog version, so agents can read its guides.
5. A new runtime dependency requires a new ADR or an update to this one.

## Alternatives considered

- **React with TanStack, as in Serra.** It keeps a second model for state and failures beside Effect and adds several dependencies.
- **React with `@effect/atom-react`.** It bridges Effect state into React but keeps React rendering and its hooks model.

## Consequences

Services and components share Schemas, Layers, typed failures, and `TestClock`.
Every Effect UI module is marked `@stability unstable`. A minor Effect release can change its API, so each upgrade requires reading the release notes.
The Effect UI guides use `@effect/vitest`. This repository runs tests on `bun test` and adapts the examples.
The Effect UI ecosystem is younger than React. Missing components must come from `effect/ui/kit` or local implementations.

## References

- [ADR-0002](0002-use-bun-and-shared-oxlint-presets.md).
- [Effect UI practices](../best_practices/effect-ui.md).
- [Effect UI guides at `effect@4.2.0`](https://github.com/Effect-TS/effect/tree/effect%404.2.0/ai-docs/src/90_ui).

**2026-12-02:** [ADR-0004](0004-drive-providers-through-structured-adapters.md) and [ADR-0006](0006-commit-orchestration-state-before-side-effects.md) propose `@anthropic-ai/claude-agent-sdk` and `@effect/sql-sqlite-bun` as the next runtime dependencies.

**2026-12-02:** [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) supersedes ADR-0004 and replaces the Agent SDK with `@effect/platform-bun`.
