# Publish a stable desktop release

Use [Publish Release](../../../.github/workflows/release.yml) to ship the desktop app. A merge into `next` does not publish anything. See [desktop distribution](../ARCHITECTURE.md#desktop-distribution) for how the installed app finds a release.

## Before you start

Get authorization for the version, source commit and publication. The workflow must be on the default branch. It publishes to the public `equipe-tech/harness` repository. Do not put credentials in the checkout, a workflow input, an artifact or a client.

1. Enable GitHub Actions and allow the `production` environment to publish releases. The GitHub token needs contents write access in the publish job. Any tag rules must allow it to create `vX.Y.Z`.
2. Restrict `desktop-signing` and `production` to `next`. Require a human reviewer on `production`. Leave `desktop-build` without credentials. Keep signing credentials exclusively in the `desktop-signing` environment. Only the macOS matrix jobs for a real release select that environment.
3. For macOS, store `CSC_LINK` (base64 of one Developer ID Application .p12), `CSC_KEY_PASSWORD`, `APPLE_API_KEY` (base64 of the App Store Connect .p8), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`. Grant access to notarization and preserve the signing identity across updates. Linux builds do not require signing credentials.

## Steps

1. Open **Actions > Publish Release > Run workflow**, select `next` and choose `patch`, `minor` or `major`. The highest stable `vX.Y.Z` tag is authoritative, starting at `0.0.0`. For example, choose `minor` for an initial `0.1.0`.
2. Leave **dry_run** checked for rehearsal. It runs validation, builds macOS and Linux on four native runners (x64 and ARM64 for each OS), opens a disposable workspace on each and assembles the same release file set. It neither uses distribution secrets nor creates a release or tag. macOS uses a local ad hoc signature. Do not distribute these artifacts.
3. Check the commit, calculated version, tests and smoke results. Repeat from the same commit with **dry_run** unchecked to authorize signing and release. Review the run summary and approve the `production` job only for the intended commit and version. Each dispatch rebuilds from its own immutable workflow SHA.
4. The publisher verifies the stable tag set, uploads the installers and update metadata to a draft with generated notes, and compares the remote asset hashes and target commit before publishing it as the latest release.

## Verify

- Confirm the expected tag and commit on [Releases](https://github.com/equipe-tech/harness/releases/latest). Download the assets to an empty directory. Check `sha256sum --check SHA256SUMS` or `shasum -a 256 -c SHA256SUMS`.
- Check the six installer links and SHA256SUMS in the [README](../../../README.md#desktop) against the release. Verify Developer ID and notarization on macOS and both Linux formats on clean machines.
- From the previous stable app, use **Help > Check for Updates**. Confirm **Later** keeps the session open, then choose **Restart and Update** when all runs can stop. Check the installed version, saved workspace and provider access. Test installation alone for the first release.
- When the previous stable app has **Settings > Updates**, also wait for the sidebar to show **Restart to update** or use **Check for updates** on that page. Confirm the release notes match the release, that **Later** leaves **Restart to update** available, and that the sidebar shows **Restarting…** only after **Restart and Update**. If the app reopens on the old version, it must show that the update did not install.
- Repeat the upgrade with a service installed from the previous desktop version. Choose **Quit Harness** at the service prompt. Confirm the original service still runs. Reopen Harness and choose **Restart service** after all runs finish. Verify that the service PID changes and the sidebar and editor load.

## Back out

An installed client rejects downgrades. Publish a corrected higher patch from a reviewed revert on `next`. If a release must be withdrawn, obtain explicit authorization, restore the last good release as latest, and verify the download links. Never overwrite a tag or reuse a published version. Withdrawal cannot recall an already downloaded installer.

When backing out the [Claude account check](../adr/0100-recheck-the-claude-account-when-it-changes.md), revert the provider behavior only. Keep `AccountCheckFailed` in `RetriedFailure` in [the event contract](../../../packages/contracts/src/thread-event.ts) and keep its retry and pause labels in `work-summary.ts` and `run-stop.ts`. A full revert prevents the app from reading threads with that reason in `ResponseRetryScheduled` or `RunPaused`. Before publishing the higher patch, run `bun test ./packages/agent-loop/src/agent-loop-retry.test.ts` and reopen a disposable thread saved by the affected release with that reason. Do not rewrite saved history.

## Recover a blank desktop window

Without a linked CLI, substitute `bun --no-env-file apps/cli/src/main.ts` for `harness` from the checkout.

1. Open a shell as the same user who runs the affected desktop.
2. Export the desktop's `HARNESS_DATABASE` path. If the desktop uses the default database, unset `HARNESS_DATABASE` instead.
3. Run `harness service status`.
4. Verify the registration path and PID against the affected desktop's launchd agent or systemd user unit. If either differs or is unknown, stop here.
5. Wait for active runs on that service to finish. A restart interrupts runs for all clients.
6. Run `harness service restart` in the same shell.
7. Confirm that `harness service status` reports a new PID for the same registration.
8. Reopen Harness.

## If it fails

| Symptom | Action |
| --- | --- |
| Bun revision mismatch | Start a fresh run so every runner uses the same Bun revision. |
| Server compilation failure | Reproduce with the pinned Bun on the same platform. Do not publish the remaining platforms alone. |
| Native smoke or signing failure | Inspect the failed job. Fix permissions, runner support, credentials or package contents. Do not bypass the check. |
| macOS loads the workspace page but not the editor | [Diagnose startup](../TOOLING.md#diagnose-a-macos-startup-failure). A WebSocket that closes after its first reply can indicate a failed workspace read. Check the SQLite version used by Bun on that runner. |
| Blank window after upgrading a desktop with a background service | [Verify the affected service](#recover-a-blank-desktop-window) before restarting it. |
| Stale tags or incomplete draft | Inspect current tags and drafts. With authorization, discard only an unpublished failed draft for that exact commit. Start a fresh run. |
