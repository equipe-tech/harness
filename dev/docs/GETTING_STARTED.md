# Getting started

## Prerequisites

- Install the exact Bun release in the `packageManager` field of [package.json](../../package.json).
  Use `npm install --global bun@<version>` or your version manager. Check the result with `bun --version`.
  CI reads the same field.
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
bun run packages/provider-codex/scripts/sign-in.ts sign-in
```

Start the local server and leave it running:

```bash
harness server
```

The server owns every run. Only one server can use a database at a time. In another terminal, change to the project directory and run a prompt:

```bash
harness "Read the project instructions and explain how to run the tests."
```

For Claude, sign in to Claude Code, keep `claude` on `PATH` for the server, and pass `--model claude-opus-5-6`. Models work through code mode. Tools run with your local permissions, without approvals or an OS sandbox. They use the environment of the terminal that started the server.

To connect more accounts, run the Codex sign-in again or `bun packages/provider-claude/scripts/accounts.ts add`. The [Codex provider](../../packages/provider-codex/README.md#sign-in-for-development) and [Claude provider](../../packages/provider-claude/README.md#accounts) guides list the account commands. Pass `--account` with an account email to run a thread on that account, or `--account auto` to let Harness choose. When an account reaches its usage limit, the run continues on another account of the same provider.

Harness writes assistant text to stdout and run status, errors, and the summary to stderr.

The summary counts completed model responses. Use the resume command printed at the end of the run:

```bash
harness --thread THREAD_ID "Now run the tests."
```

Harness uses the original working directory even if you resume from another directory. It keeps the thread's model, thinking level, and speed unless you pass a flag to change them. You cannot change those settings while a run is open. Omit the prompt and `--attach` to recover an open run, process pending input, or follow a run that the server already runs. With `--attach` and no prompt, Harness sends the images without text.

Press Ctrl-C once to cancel the run. Press Ctrl-C again to exit without waiting for the server. A run that you do not cancel continues on the server after the CLI exits. A prompt can have at most 10,000 characters.

## Build the native CLI and server

For a local build with Bun's experimental ahead-of-time compiler, run these commands from the checkout root on the target machine.

```sh
bun run build:native
apps/cli/dist/native/harness server --demo
```

The preview uses sample threads. Omit `--demo` to serve your local threads. Run `apps/cli/dist/native/harness` with the usual CLI arguments in a second terminal. Only one server can own that database at a time. Keep the entire `apps/cli/dist/native` directory together when moving the executable. It needs the adjacent `runtime/rg` for search. Pass environment variables directly to the process. The executable does not load a checkout's `.env` or `bunfig.toml`.

`apps/cli/dist/native/harness --version` prints the output of `git describe` from the build, for example `0.3.0` at a release tag or `0.3.0-12-g2b397d35` 12 commits later. If the build commit cannot reach a release tag, for example in a shallow clone, it prints `0.0.0-g` and the commit. It prints `0.0.0-dev` when the CLI runs from source.

Rebuild after changing the CLI, server, workers or browser client. Use `bun run dev` when iterating on source. Building the executable leaves the desktop app and existing service registrations unchanged.

## Run the server in the background

Click the connection indicator beside **Settings** or go to **Settings > System > Server** to check the current server, startup at login, active runs, uptime, CPU and memory. Expand **Diagnostics** for the port, heap, event loop lag, disk space and child processes. The first vitals sample takes about 30 seconds. The page refreshes every five seconds while open.

To keep runs active after quitting the desktop app, choose **Install service** and confirm in the native dialog. Installing, restarting or uninstalling from the desktop interrupts active runs and reloads the workspace. Runs active in the last hour continue on the next server. Let longer steps finish first, or choose **Retry** afterwards. Uninstalling returns to a desktop-owned server. Keep the installing app in place. The browser, AppImage and servers started in a terminal show CLI instructions instead.

For a terminal installation, use the [linked CLI](#run-a-thread-in-your-terminal) from a trusted checkout or the [native CLI](#build-the-native-cli-and-server). Keep the installing files in place. The desktop installer does not install the CLI or register a service.

1. Wait for active runs to finish. Quit the desktop app if it started the server (Command-Q on macOS), or stop the foreground server with Ctrl-C.
2. Run `harness service install` as your normal user. This starts the server now and registers it for future logins. On macOS it uses a launchd agent in your graphical session. On Linux it requires a systemd user manager. To keep the Linux service running after logout, ask your administrator about user lingering.
3. Run `harness service status` to check the server address, process ID, and registration path. On Linux it also reports what to expect after logout and after a reboot, and what to change. `not verified` means that the host did not answer. Open the desktop app, run a prompt, or use `harness open` to sign in from a browser. The service does not print pairing links to logs.

Use the same `HARNESS_DATABASE` for every command and client. Installation records the database, `HARNESS_PORT`, home directory, absolute entries in `PATH`, and the paths to the installing program. A native installation runs the executable directly. A linked CLI installation needs Bun and the checkout. The user manager supplies the rest of the environment. Make sure Git and any provider tools are on the path before installation. Each database needs its own available port.

- `harness service install` leaves an already running service alone. If another server owns the database, installation refuses to take over.
- `harness service restart` restarts the server with its installed configuration. Reactivate or reopen the desktop app to reconnect to the new socket.
- `harness service uninstall` stops the service and removes it from startup without deleting threads or credentials. Uninstall and reinstall to change the recorded paths or port.

Restart and uninstall interrupt active runs on the service. The next server continues a run whose last event is at most an hour old, up to five times for each message. Choose **Retry** to continue any other run. Quitting the desktop app or stopping a foreground server with Ctrl-C leaves its active runs until you choose **Retry** or send a message. If startup cannot be confirmed, check the registration with `harness service status` and check whether the port is free. Remove the registration with `harness service uninstall` if you no longer want automatic startup.

## Open the desktop app

For an installed build on macOS or Linux, choose the [installer for your processor](../../README.md#desktop) from the [latest stable release](https://github.com/equipe-tech/harness/releases/latest). The installers include Electron, Bun, the web app, server and ripgrep. Provider sign-in and external tools such as Git, GitHub CLI and Claude Code are separate.

The installed app checks for updates after launch, hourly and on resume. It downloads newer stable releases in the background. **Later** defers installation until you choose **Help > Check for Updates** or reopen the app. **Restart and Update** interrupts runs on a desktop-owned server, and those active in the last hour continue after the update. Choose **Later** to let long runs finish. A command in progress does not run again. Run AppImages directly rather than from an extracted directory. Debian packages can request administrator approval.

From the checkout, run:

```bash
bun run desktop
```

The first launch downloads Electron. The desktop window shows the same workspace as the browser and signs in automatically. Run the command again to bring the existing window forward. If a separately started server changed ports, the window pairs with the new server.

On macOS, closing the window hides it. Click the Dock icon to restore it, or use Command-Q to quit. On Linux, closing the window quits the app.

- If a server already owns the selected database, the desktop app connects to it. Quitting leaves that server and its runs active.
- Otherwise the app starts the server. Quitting interrupts its runs, including runs started from other clients. To keep work running after you quit, [install the user service](#run-the-server-in-the-background) or start `harness server` in another terminal **before** opening the desktop app.

Use the same `HARNESS_DATABASE` as the CLI. `HARNESS_PORT` applies only when starting a server. Desktop preferences and drafts live in a separate Chromium profile for each database, under `~/.harness/desktop/`. Like browser storage, they are specific to the server port. If the session expires, quit and reopen the desktop app.

## Open the local web app

Run `bun run preview` to open the design preview with sample threads. Open `http://127.0.0.1:9411/` in a browser.

Choose **All command states** under **background-commands** or open `http://127.0.0.1:9411/?thread=background-commands`. Click the command count beside the worker badge to open the composer tray. Open the right panel to see all commands under **Overview**, including finished ones. Select a command to open its log in a tab. The preview simulates log updates without starting processes. Delete buttons are disabled.

Run `bun run dev` or `harness server` instead to open your local threads. Both start the same server, which bundles the web app on the first request. Open the pairing link that the server prints within five minutes. The link signs in one browser for 30 days, including across server restarts on the same port. To sign in again or in another browser, run `harness open` while the server runs. To sign out every browser, delete the `.session-key` file next to the database, `~/.harness/threads.sqlite.session-key` by default, and restart the server.

Set `HARNESS_PORT` to change the listening port, or to `0` to let the system choose one. Set `HARNESS_DATABASE` to use a different SQLite file. By default, the server uses `~/.harness/threads.sqlite`. Set the same `HARNESS_DATABASE` for the CLI so that it finds that server.

Select an existing thread to send a message with its saved settings. Press Enter to send and Shift+Enter for a new line. Leave the server running to keep the run active after closing or refreshing the browser. Select Stop to cancel a running thread or an open run that failed.

Select New chat to start a thread. Choose the project and branch below the message field:

- Type `~/` or `/` in the project search to list folders on the server machine. Press Enter to add the highlighted folder.
- Keep New worktree selected to work in a separate checkout under `~/.harness/worktrees/`. Harness asks the naming model for an English branch name before creating the worktree. If the task is unclear or the model is unavailable, Harness uses `harness/<hash>`. The coordinator can refine an automatic name in place before the first commit. To skip that request, type an exact name such as `fix/login-timeout` in the branch chooser and select **Name new branch: fix/login-timeout**. Searching alone changes nothing. Reopen the chooser and select **Use automatic branch name** to reset. An existing branch is never overwritten.
- Select another branch without New worktree to switch the project checkout. Harness refuses the switch if tracked files have changes.

The browser and the CLI show the same threads. Either one can cancel a run that the other started. The preview never runs an agent.

Under **Settings > Models**, **Naming** applies to every project:

- **Automatic thread titles** is on by default. Harness shows the first accepted message immediately, then asks for a short title in the message's language. Turning this off keeps the first line as the title. Renaming a thread yourself always takes precedence and never renames its branch.
- **Naming model** defaults to **Use conversation model**. Choose a model here for automatic thread titles and branch names without changing the model that runs the conversation. Choosing another provider sends naming requests to that provider using one of its connected accounts. If the chosen model is no longer available, select a replacement or return to **Use conversation model**.

Archiving a clean worktree can remove an unused automatic branch. Reopening the thread restores the checkout at the same commit, with a different name if necessary. Harness keeps branches with commits, local evidence of publication, or names you selected.

Each naming request sends up to 4,096 characters of the initial text to the selected provider, without attachments or tools. Changing these settings does not rename existing threads or branches.

### Refer to another thread or a group

Type `@` and part of a name in the composer to pick a thread or a group of the same project.

To copy a reference instead, open the source thread's menu and choose **Copy thread reference**. Paste the reference into a message in another thread in the same project. For example, ask `Compare this order with the quantity I confirmed in [[thread:ID]]`, using the reference you copied.

For a group, choose **Copy group reference** in the group menu. A pasted reference becomes a chip when the composer knows the thread or group.

This grants the running agent access through recall to the accepted user messages and answers of the other thread. For a group, it covers the other coordinator threads of the same project that are in the group at that moment, without archived threads or workers. The reference works across worktrees in that project. Paste it again to authorize another run. Retrieved text may remain in the receiving thread and be sent to its provider.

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
