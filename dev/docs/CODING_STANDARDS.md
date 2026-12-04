# Coding standards

Write code for the next engineer. Prefer explicit ownership and predictable behavior over local cleverness.
The executable policy lives in [oxlint.config.ts](../../oxlint.config.ts). The [lint policy](best_practices/lint-policy.md) explains its sources and scopes.

## Readability

- Name the domain and the operation, not a generic data shape.
- Give each function one responsibility and expose side effects through its name and type.
- Separate logical steps with blank lines. `landmines/padding-between-statements` fixes this automatically.
- Keep pure decisions separate from I/O and runtime composition.
- Use English identifiers.
- Do not add code comments without the user's exact request to `add comments`.

## File names

- Effect UI app modules follow the [Effect UI project structure](best_practices/effect-ui.md#project-structure), with PascalCase component, page, and domain files.
- Scripts, tooling, and configuration use kebab-case file names.
- Never create generic `utils`, `helpers`, `common`, or `misc` modules.

## Types and boundaries

Decode HTTP, files, configuration, and external responses at the owning boundary with `Schema`.
Preserve validated domain types instead of parsing them again throughout the application.
Type assertions and broad types cannot repair an incorrect boundary contract. The lint policy rejects type assertions.
Read configuration at composition and pass typed values to services.
Keep secrets in `Redacted` until the I/O boundary and never log raw causes or private payloads.

## Effect and resources

Search the installed Effect APIs before writing a helper, parser, or cache.
Use tagged expected failures, explicit service interfaces, and Layers with visible dependencies.
Manage asynchronous work and resources through Scope.
Keep imperative Effect execution at process and presentation edges.
The [Effect practices](best_practices/effect.md) and [Effect UI practices](best_practices/effect-ui.md) cover the details.

## Runtime APIs

Choose the first API in this order that covers the operation with the same guarantees:

1. A Bun API (`Bun.*` or `bun:*`) or a web-standard API.
2. An Effect platform service, such as `FileSystem` or `ChildProcess`.
3. A `node:*` module.

On Bun, the Effect platform services call the `node:*` modules, and Bun implements those modules natively.
An Effect service adds typed failures, interruption, and Layers. It does not add speed.
A Bun API is faster for some operations only. Measure before a replacement of working code.

`node:path` and `node:os` are allowed in every file.
Bun has no API for them, and the Effect `Path` service on Bun is `node:path`.
[`no-restricted-imports`](../../oxlint.config.ts) blocks every other `node:*` import in workspace production files, with explicit exceptions.
The rule checks module names only, so reviews still check the order of preference.

## Design principles

Prefer a single reason to change, narrow interfaces, substitutable implementations, and dependency inversion through capabilities.
Keep modules composable, domain-based, idiomatic, and predictable.
Extract duplicated behavior when a shared owner exists, not merely because two fragments look similar.
Apps compose packages. Packages never import apps or `repos/`.

## Verification

Run focused checks and the repository gate described in [TOOLING.md](TOOLING.md).
