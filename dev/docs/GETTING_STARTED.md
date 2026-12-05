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

## Run a thread in your terminal

From the Harness checkout, register the executable with Bun:

```bash
bun link --cwd apps/cli
```

Make sure Bun's global bin directory is on `PATH`. To use the default Codex model, sign in from the Harness checkout:

```bash
bun run packages/provider-codex/scripts/sign-in.ts
```

Change to the project directory and run a prompt:

```bash
harness "Read the project instructions and explain how to run the tests."
```

For Claude, sign in to Claude Code, keep `claude` on `PATH`, and pass `--model claude-opus-5-5`. Harness uses code mode by default. Pass `--tool-mode direct` to expose work tools directly. Tools run with your local permissions, without approvals or an OS sandbox.

Harness writes assistant text to stdout and run status, errors, and the summary to stderr.

The summary counts completed model responses. Use the resume command printed at the end of the run:

```bash
harness --thread THREAD_ID "Now run the tests."
```

Harness uses the original working directory even if you resume from another directory. It keeps the thread's model, thinking level, speed, and tool mode unless you pass a flag to change them. You cannot change those settings while a run is open. Omit the prompt to recover an open run or process pending input.

Press Ctrl-C once to cancel an open run, even during resume startup. If there is no open run yet, the prompt stays queued for the next resume. Press Ctrl-C again to stop the command-session process groups and exit without waiting for cleanup. The CLI may have already printed the summary.

## Open the local web app

Run `bun run preview` to open the design preview with sample threads. Open `http://127.0.0.1:9411/` in a browser.

Run `bun run dev` instead to open your local threads. Open the URL printed by the server. Copy the token from the printed file path into the unlock form. After a server restart, the browser returns to the unlock form for the new token.

Set `HARNESS_PORT` to change the listening port. Set `HARNESS_DATABASE` to use a different SQLite file. By default, the server uses `~/.harness/threads.sqlite`.

Select an existing thread to send a message with its saved settings. Press Enter to send and Shift+Enter for a new line. Leave the server running to keep the run active after closing or refreshing the browser. Select Stop to cancel a running thread or an open run that failed.

Select New chat to start a thread. Choose the project, branch, and machine below the message field:

- Type `~/` or `/` in the project search to list folders on the server machine. Press Enter to add the highlighted folder.
- Keep New worktree selected to work in a separate checkout under `~/.harness/worktrees/`.
- Select another branch without New worktree to switch the project checkout. Harness refuses the switch if tracked files have changes.

The CLI cancels runs that it starts. Stop in the browser cannot cancel a run that the CLI owns. The preview never runs an agent.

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
