# Harness

Harness is an orchestration tool. It drives the native coding agents that a user already runs, such as Claude Code, and lets them work as a team.
It builds on [Effect](https://effect.website) v4 and Effect UI, with Bun as the runtime and toolchain.
The [architecture](dev/docs/ARCHITECTURE.md) describes the target design, and the [glossary](GLOSSARY.md) defines its terms.

## Run locally

Use the Bun version in [package.json](package.json), Node from [.node-version](.node-version), and [hk](https://hk.jdx.dev).

```bash
bun install --frozen-lockfile
bun run verify
bun run test
```

## Workspace

- `apps/` and `packages/` contain applications and their owners.
- [`dev/`](dev/README.md) contains developer scripts and developer documentation.
- `scripts/` contains the check gate and Git hook entrypoints.
- `repos/` contains read-only references, not dependencies.

## Read next

- [Getting started](dev/docs/GETTING_STARTED.md): prerequisites and the first local run.
- [Contributing](CONTRIBUTING.md): workflow and repository rules.
- [Architecture](dev/docs/ARCHITECTURE.md): components, responsibilities, and boundaries.
- [Developer documentation](dev/docs/README.md): setup, conventions, and operations.
