# Architecture

This document describes the current components, their responsibilities, and their boundaries.
Accepted [ADRs](adr/README.md) record the decisions behind each boundary.

## Foundation

- [ADR 0001](adr/0001-build-on-effect-and-effect-ui.md): Effect v4 is the application foundation, and Effect UI renders interfaces.
- [ADR 0002](adr/0002-use-bun-and-shared-oxlint-presets.md): Bun is the runtime and toolchain, and shared Oxlint presets define the lint policy.

## Workspace

| Path | Responsibility |
| --- | --- |
| `apps/*` | Deployable entry points. Apps compose packages and provide platform Layers |
| `packages/*` | Owners of domain logic, services, and Effect UI components shared by apps |
| `dev/` | Developer scripts and documentation |
| `scripts/` | The check gate and Git hook entrypoints |
| `repos/` | Read-only references pinned in `repos.json`, never imported |

## Dependency direction

Apps depend on packages. Packages never import apps or `repos/`.
Inside an Effect UI app, `domain` imports only packages and other `domain` files, and pages import features.
The [Effect UI practices](best_practices/effect-ui.md#project-structure) define the full direction.

Update this document when a change adds a component, moves a responsibility, or changes a flow.
