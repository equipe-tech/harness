# Tooling

## Toolchain and dependencies

[package.json](../../package.json) declares Bun, the workspace catalog, and everyday commands.
Bun installs, runs scripts, formats, lints, type checks, and tests. The repository uses no npm, pnpm, Yarn, Prettier, ESLint, Vitest, or Jest.
`bun.lock` records dependency resolution. The catalog holds every version that several manifests share.
The root override keeps Electron and Bun on one set of `@types/node` declarations. Loading both sets in the server project hides Bun's stream methods, including `ReadableStream.text()`.

[`bunfig.toml`](../../bunfig.toml) configures the isolated linker and a seven-day minimum registry release age.
The isolated linker resolves only declared dependencies, so an undeclared import fails to install or type check.
The release age policy excludes these packages:

- `effect`, `typescript`, and `bun-types`, which the repository adopts on release.
- `@effect/sql-sqlite-bun`, which uses the same release as `effect`.
- `@interfere/landmines` and `@nkzw/oxlint-config`, which the lint presets pin to releases younger than the window.

For a dependency update, review those exceptions and remove an entry once its pinned release passes the window.

## Complete gate

While iterating, run only the focused file or check you touched.
When finished editing, run the complete offline gate:

```bash
bun run verify
bun run test
```

[`scripts/verify.sh`](../../scripts/verify.sh) runs these steps in parallel and prints the output of each failed step:

- Formatting with `bun fmt --check`, configured by [`.oxfmtrc.json`](../../.oxfmtrc.json).
- Browser type checks with `bun check --project apps/web/tsconfig.json`. The web project enables DOM types without changing Bun's server types.
- Lint and type checks in one pass with `bun lint --type-aware --type-check --max-warnings 0`, configured by [`oxlint.config.ts`](../../oxlint.config.ts) and [`tsconfig.json`](../../tsconfig.json).
- Import checks with [`unimported.ts`](../scripts/unimported.ts). It reports an export, a package entrypoint, or a dependency that nothing imports.
- Duplicate checks with [`duplicate-declarations.ts`](../scripts/duplicate-declarations.ts). It reports a function that two files of one package declare with the same text, and a selector that a stylesheet opens twice.

`unimported.ts` also reports an export that only tests use and its own module never calls.
Both checks read source text, so they follow the formatter's layout and compare production files and test files separately.

`bun run test` runs every `*.test.ts` file in parallel workers, isolates modules per file, and runs in random order.
[`bunfig.toml`](../../bunfig.toml) loads [`dev/scripts/test-environment.ts`](../scripts/test-environment.ts), which removes `HARNESS_DATABASE` and `HARNESS_PORT` before each test file. A shell inside a Harness thread inherits both, and a spawned CLI or server would otherwise reach the live database and server instead of its temporary home.
No suite retries a failed test.

On a machine with a graphical session, run `bun run --cwd apps/desktop smoke` to exercise Electron with a disposable profile. The smoke check pairs through one private socket, stops that server, and launches again against another port. It checks that only the primary instance requests pairing and that neither TCP listener receives desktop traffic.

## Focused feedback

| Change | Command |
| --- | --- |
| One test file | `bun test ./<file>` |
| Formatting | `bun fmt <files>` |
| Types | `bun check` |
| Lint | `bun lint <files>` |

For code fixes, run `bun lint --fix <files>` before `bun fmt <files>`.
To reproduce an order-dependent failure, rerun with the printed `--seed=<n>`.
[`oxlint.config.ts`](../../oxlint.config.ts) owns lint rules and numeric limits. Never raise a limit for new code.
No automated check covers Markdown links, anchors, or factual accuracy. The formatter ignores Markdown.

## Offline code mode comparison

From the repository root, give the [driver](../scripts/code-mode-eval.sh) one or more trusted local refs. Use `--json` for one JSON object per ref instead of tables. If a ref cannot be resolved, installed or evaluated, the driver reports `{variant, ref, success: false}` on its line, tries the remaining refs and exits nonzero. Diagnostics go to stderr.

```bash
bash dev/scripts/code-mode-eval.sh baseline=HEAD
bash dev/scripts/code-mode-eval.sh --json baseline="$before" compact="$compact" discovery="$discovery" state="$state"
```

The driver archives each commit under `/tmp`, runs `bun install --frozen-lockfile --ignore-scripts` and copies the same [workloads](../scripts/code-mode-eval.ts) into each archive. Populate the Bun cache first for a disconnected run. The driver removes the archives on exit. The code from each ref runs with your permissions, without a sandbox.

Each task uses a fresh SQLite database and project, the thread runtime without server-only tools, and real QuickJS cells. A scripted provider with no model profile checks each result in the next request. It makes no external requests and does not trigger history compaction. The driver exits nonzero for wrong results, unexpected validation counts or file contents, or missing APIs. Do not compare costs for failed tasks.

- `baseline` and `compact` send identical scripts. The ref supplies the tool descriptions. Labels select a strategy, not a runtime feature flag.
- `discovery` and `state` also request `api('exec_command')` in a separate cell before running the command. The lookup enters history and costs a request. The search and edit task needs no lookup.
- Only `state` uses synchronous `store` and `load` across the three orders cells. Other strategies reread the same large input for each question.
- `validation-control` deliberately submits one invalid read before recovering. It checks the counter, not a model's error rate.

Input bytes sum the UTF-8 JSON sizes of `{systemPrompt, tools, messages}` on every request, including replay and the final stop request. Output bytes count each scripted tool call item once. Token estimates round each task total up at four bytes per token. These are not provider wire sizes, usage, billing or cache measurements.

The [provider comparison](../scripts/code-mode-wire.ts) also measures each request through both local adapters. `codexRequestBytes` counts the serialized Responses body with free-form exec calls and matching custom tool outputs. `claudeReplayBytes` counts the system prompt, MCP listing and structured history as if every request had to import history into a fresh CLI process. Compare each measure across refs, not against the other provider. This does not measure live CLI reuse, model behavior or the providers' tokenizers.

- Scripts count started cells. Failed cells include JavaScript errors and unhandled tool failures. Nested calls count journaled starts, including rejected calls. Validation errors count failed tool outcomes prefixed with `Invalid arguments for `.
- Costly repeats count additional calls with identical tool name and JSON arguments among successful nested results of at least 8 KiB of JSON.
- Elapsed milliseconds cover only the local `AgentLoop.run`, including first-use work, not setup or verification.
- Production LOC counts nonblank TypeScript and TSX lines under app and package `src` directories, excluding declarations, tests and fixtures. Compare otherwise identical refs to attribute a delta.

### Compare provider-reported usage

To compare actual model behavior, use the same model, thinking level, speed, isolated fixture, input and completion rubric across refs. Start one fresh, text-only evaluation thread per trial. Run each trial in a disposable environment with its own database. Never point the comparison at a personal or production database.

```bash
bun dev/scripts/code-mode-recording.ts /path/to/trial.sqlite THREAD_ID
```

The [recording reader](../scripts/code-mode-recording.ts) opens the named database read-only and prints aggregate metrics, not prompts or tool output. It requires one fresh text prompt accepted by one run, responses from one model and a terminal run event. It rejects continuations, background inputs and question replies. Later session bookkeeping does not extend the measured run. Token totals come from committed response events. Input includes cache reads and writes, which are also reported separately. Requests count ended responses, not retries without usage. Elapsed time covers input queue to terminal event. Check the task result separately: a run can end normally with the wrong answer. Keep the trial label, commit and scored outcome alongside the output.

## Validation

[CI](../../.github/workflows/ci.yml) runs on pull requests, merge groups, pushes to `next`, and manual dispatch.
The `Required validation` job runs `bun run verify` and `bun run test`.
The `next` ruleset requires a pull request, `Required validation`, and `Secret scan`, and merges through the merge queue.
Pull requests from forks run workflows only after a maintainer approves them.
The [setup action](../../.github/actions/setup/action.yml) installs Bun canary and restores `node_modules` by the hash of `bun.lock` and `bunfig.toml`.
On a miss, it installs with `bun install --frozen-lockfile --ignore-scripts` and saves the cache outside pull requests.

## Hooks and secret scanning

[hk](https://hk.jdx.dev) runs the Git hooks from [`hk.pkl`](../../hk.pkl). `bun install` installs the hooks.

- `pre-commit` lints and formats the staged files, fixes what it can, and stages the fixes.
- `commit-msg` checks Conventional Commits through [`commitlint.config.cjs`](../../commitlint.config.cjs).
- `pre-push` runs [`pre-push.ts`](../../scripts/hooks/pre-push.ts): the secret scan of the pushed commits, `bun run verify`, and `bun run test`.

Never bypass hooks or commit with a red gate.
The local secret scan skips with a hint when `gitleaks` is not installed.
[.gitleaks.toml](../../.gitleaks.toml) extends the default rules. For an exception, constrain both the path and the content.
The [secret scan workflow](../../.github/workflows/secret-scan.yml) scans the full repository history and does not depend on the local hook.
It runs the gitleaks CLI from a checksum-verified release, so it needs no license secret.

## References

[`repos.json`](../../repos.json) pins read-only reference checkouts by commit.
`bun run repos:sync` runs [`agent-repos.ts`](../scripts/agent-repos.ts), which clones each reference into `repos/` or moves it to the pinned commit.
The script refuses to move a checkout with local changes or a different origin.

## Desktop packaging

Run a local rehearsal on macOS or Linux on the target architecture with Node from `.node-version` and the workspace Bun toolchain. Replace `arm64` with `x64` on Intel or AMD.

On macOS, select Xcode 26 or later with `xcode-select` or `DEVELOPER_DIR`. The packager compiles the [Icon Composer app icon](../../apps/desktop/assets/Harness.icon) with its `actool`. The icon holds the light, dark, and tinted appearances. Linux uses [`icon.png`](../../apps/desktop/assets/icon.png).

```bash
bun run --cwd apps/desktop bundle
bun run --cwd apps/desktop package 0.1.0 arm64 unsigned
bun apps/desktop/scripts/smoke-package.ts 0.1.0
```

The package script recreates `apps/desktop/dist/out`. The smoke check uses a disposable home, validates the update provider, runtime and search binary, and opens the packaged workspace without contacting the update service. Use `xvfb-run -a` for a headless Linux runner. The [release runbook](runbooks/publish-desktop.md) covers signed builds and distribution.

### Diagnose a macOS startup failure

Dispatch CI with a temporary public certificate to test the workspace reader against the macOS runner's SQLite and open one unsigned ARM64 package. This job needs no signing secrets and publishes no release. Keep the private key outside the checkout.

```bash
diagnostic=$(mktemp -d)
openssl req -x509 -newkey rsa:3072 -nodes -days 3 -subj /CN=DesktopSmoke \
  -keyout "$diagnostic/private.pem" -out "$diagnostic/recipient.crt"
gh workflow run ci.yml --ref "$(git branch --show-current)" \
  -f smoke_recipient="$(openssl base64 -A -in "$diagnostic/recipient.crt")"
```

If the smoke check fails, the runner encrypts the log and an app-window screenshot taken after 15 seconds, if available. The artifact expires after one day. Download it from the run you dispatched. Open the decrypted files locally and never paste raw output in a public issue.

```bash
gh run download RUN_ID -n desktop-smoke -D "$diagnostic"
openssl cms -decrypt -binary -inform DER -in "$diagnostic/desktop-smoke.cms" \
  -inkey "$diagnostic/private.pem" | tar -xz -C "$diagnostic" smoke.log workspace.png
```
