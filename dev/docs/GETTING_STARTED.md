# Getting started

## Prerequisites

- Install Bun at the version declared in [package.json](../../package.json).
  The repository pins a canary build because `bun lint`, `bun fmt`, and `bun check` ship only in canary builds.
  Install that version with `npm install --global bun@<version>`. CI installs the current canary build.
  The npm canary `1.4.5-canary.20261123.1` reports `1.4.6-canary.1` in `bun --version`.
- Install Node from [.node-version](../../.node-version).
- Install [hk](https://hk.jdx.dev) for Git hooks and [gitleaks](https://github.com/gitleaks/gitleaks) for the pre-push secret scan: `brew install hk gitleaks`.
- Read [AGENTS.md](../../AGENTS.md) before changing the repository.

## Prepare the checkout

```bash
bun install --frozen-lockfile
```

The workspace contains `apps/*` and `packages/*`.
Bun installs the dependencies and configures the Git hooks through `prepare` (`hk install`).
[`bunfig.toml`](../../bunfig.toml) selects the isolated linker and the minimum release age policy.
If a task needs the pinned Effect source or the Effect UI guides, run `bun run repos:sync`.
Local execution and CI do not require `repos/`.

## Everyday commands

| Task | Command |
| --- | --- |
| Run formatting, lint, and type checks | `bun run verify` |
| Run the test suite | `bun run test` |
| Fix lint and formatting | `bun run fix` |
| Synchronize pinned references | `bun run repos:sync` |

## Next steps

- Read [Tooling](TOOLING.md) for focused feedback, hooks, and CI.
- Read the [architecture](ARCHITECTURE.md) before changing components or their boundaries.
- Read the [Effect UI practices](best_practices/effect-ui.md) before writing a component.
