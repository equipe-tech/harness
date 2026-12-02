# TypeScript and Effect

These conventions govern maintained app and package code.
The root catalog and lockfile define installed versions. Read installed dependencies for API authority.
`repos.json` pins a read-only Effect checkout at the same version for its guides and source.

## Finding APIs

- Search `node_modules/effect/src` before introducing a local helper, parser, or cache.
- Read `repos/effect/LLMS.md` for the guide index after `bun run repos:sync`.
- Import current modules such as `effect/http` and `effect/testing` from the `effect` package.
- Treat modules marked `@stability unstable` as subject to change between minor releases.

## Ownership and composition

Declare service interfaces, tags, expected failures, and Layers in the owning module.
Keep dependencies visible until composition selects implementations.
Use pure functions for decisions without I/O.
Apps provide platform Layers. Owners provide their own domain Layers.

## Parsing and types

Use `Schema` for untrusted HTTP, configuration, file, and provider values at the owner boundary.
Preserve invariants of validated domain values and establish only new invariants after computation or mutation.
Internal Effect contracts use `Option` for ordinary absence.
Use branded types for distinct identities.

## Failures, resources, and privacy

Expected failures use tagged types. Unexpected failures remain defects.
Preserve denial, conflict, unavailability, malformed responses, interruption, and external uncertainty during translation.
Return safe public messages without secrets or raw causes.
Read configuration once at composition with `Config`, and keep protected values in `Redacted`.
Manage resources and background work through Scope and propagate cancellation.

Base retries on idempotency, not only transient failure classification.
A timeout does not prove that an external mutation failed.

## Controlled scenarios

Build scenarios from controlled Layers rather than replacing modules or overwriting a production graph.
Keep scenario controls outside production, with no fallback to real providers.
