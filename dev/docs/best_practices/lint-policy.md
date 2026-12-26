# Lint policy

[oxlint.config.ts](../../../oxlint.config.ts) defines active rules, limits, and scopes.
`bun lint` runs the configuration natively and loads the JavaScript plugins that the presets declare.
Read the configuration for numeric limits rather than copying them into documentation.

## Sources

- [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config) is the base preset. It extends [`@nkzw/oxlint-config`](https://github.com/nkzw-tech/oxlint-config) and adds type safety, promise handling, and type-only import rules.
- [`@interfere/landmines`](https://github.com/interfere-inc/landmines) adds rules that keep agent-written code honest: no comments, no silent catches, and deterministic tests.

Both presets are npm dependencies. Update them through the lockfile, not by copying their sources.

## Scopes

- The Cloudflare preset applies to every file, with its own relaxations for test files and JavaScript files.
- The root configuration adds `complexity`, `typescript/consistent-type-assertions` with `assertionStyle: never`, and the global `landmines` rules.
- Global `landmines` rules cover comments, test placement and names, package exports, GitHub scripts, file length, statement padding, hex encoding, container queries, and silent catches.
- Test files, fixtures, test utilities, and `test/` directories also enforce the `landmines` test rules: no test doubles, fixed sleeps, flake masking, conditional expectations, cold starts, or unsignaled polls.
- Production files in `apps/` and `packages/` reject `process.env`, `Bun.env`, and `Date.now`. Package `scripts/` directories are entry points and stay exempt.
- Web `query` entries that name a service in `identityBoundQueries` must set `dropPrevious: true`. Web `queryMany` entries for GitHub repository and organization lists and project target inspections must set `restore: false`. The rules reject the literal `idleTimeToLive: 'Infinity'`.
- Editor and submission modules listed in the root configuration reject direct calls to `setTimeout`, `requestAnimationFrame`, `queueMicrotask`, `Effect.sleep` and `Effect.delay`. These checks and the web query checks use `no-restricted-syntax`.
- These selectors check direct syntax, not aliases, spread values, wrapper functions, or runtime event order. Review new query services against the list. Use [interaction regression tests](effect-ui.md#interaction-performance) for target validity, pending state, and the order of writes and live events.
- Test files reject `Bun.sleep` and `Schedule.spaced`. A `*.test-utils.ts` module can use `Schedule.spaced` to poll state that emits no signal.
- `scripts/` and `dev/` allow `console` and a higher complexity limit.
- Lint ignores `repos/`, `docs/`, `.agents/`, `.claude/`, and build output.

## Exceptions

- The root configuration redeclares `typescript/await-thenable` without options. `bun lint` rejects the `allowMixedPromiseArrays` option that `@nkzw/oxlint-config` sets.
- `landmines/no-scripts-directory` and `landmines/package-scripts` stay off. The check gate and hooks live in `scripts/`, and package scripts run TypeScript entrypoints with `bun`.
- `git-checkout.ts`, `command-sessions.ts` and `packaged-runtime.ts` read `process.env` to give a child process the environment of its parent.
- `preview-workspace.ts` reads `Date.now` once to date the demo data.
- `checkout-diff-revision.ts` uses `node:fs/promises` for nanosecond modification and change times without following the last symlink. Effect's file metadata omits change time and rounds modification time to milliseconds.
- `no-follow-file.ts` uses `node:fs/promises` for kernel open flags and directory descriptors. Effect's `noFollow` only protects the last path component.
- Electron's `packaged-runtime.ts` uses `node:child_process` to run the compiled server with private pipes.
- Electron's `workspace-proxy.ts` uses `node:net` and `node:fs/promises` to connect Chromium to the private socket and check its owner. Electron runs Node, not Bun.

Never add an assertion or a comment merely to satisfy a lint rule.
Fix a violation instead of exempting its file.
