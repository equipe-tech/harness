# Manage an SSH node

Use [SSH node management](../ARCHITECTURE.md#ssh-node-management) from a trusted checkout to register a Linux node you own. These commands do not switch the Desktop window. Local remains the default.

## Before you start

- Obtain permission for full workspace access. The monitor only reads, but a paired session can also write. Installing a persistent user service needs separate authorization.
- Use the project's Bun version and installed dependencies. Run the commands from the repository root. Keep the route, manifest, keys and registry outside the checkout.
- Follow the [SSH prerequisites](watch-an-ssh-workspace.md#before-you-start) and create only the [route file from step 3](watch-an-ssh-workspace.md#steps). Verify the host key independently. Do not transfer a pairing file. Use an account with a trusted POSIX login shell, a trusted PATH and no startup messages on standard output. Preparation needs noninteractive command sessions as well as Unix socket forwarding.
- The remote account owns the default database at `~/.harness/threads.sqlite`. A running installation needs a compatible CLI at `~/.harness/node/harness` or on the noninteractive PATH and a server that publishes its environment. Discovery checks that the preferred executable and its directories belong to the account and are not writable by other users. Symlinks and unsafe ancestors are rejected. Use a trusted PATH installation only when the private installation is absent. Custom database paths are not selected by these commands.

## Steps

1. Inspect the registry and the remote server. Substitute your absolute route path.

   ```sh
   nodes() { bun apps/desktop/scripts/manage-nodes.ts "$@"; }
   route=/private/path/route.json
   nodes list
   nodes probe "$route"
   ```

2. If the probe reports a compatible environment, skip installation. Only for `NotInstalled`, follow [Install a new service](#install-a-new-service) with the owner's authorization. Verify the reported ID with the owner before pairing.
3. Supply that environment ID, not the host name. Save the verified route and session, check status and follow the live workspace.

   ```sh
   nodes add "$id" "$route"
   nodes list
   nodes status "$id"
   nodes connect "$id"
   ```

4. Stop the monitor with Ctrl-C. After a server restart, the commands on this page need `nodes refresh "$id"` to discover the new socket and prove it with the existing session. An open Desktop does this on its own for the same ID, route and session. To change SSH settings, pass a new verified route as the final argument. Run `nodes status "$id"` again.
5. If the session expired or the owner rotated the session key, confirm the host and ID again. Use `nodes renew "$id"` or `nodes renew "$id" "$route"`. A different database needs its own registration, never renewal under the old ID.

### Use a registered node in Desktop

1. Open Desktop after registration. Local opens first. In the sidebar, check the node ID prefix against `nodes list`. After verification, the node name appears beside that prefix. Search also lists threads and projects by environment. The same path or thread ID on another machine is a different target.
2. Open a listed conversation, choose **New chat** on its project, or choose the destination in a new chat. Use **Prepare repository** with `owner/name` to register or clone on that node. If preparation is unconfirmed, check the listed projects and the node folder before trying again.
3. Confirm the node, project and **From origin/next** before sending. The node fetches that branch and creates a new branch and worktree. The desktop checkout and its uncommitted changes are not used. Check setup progress and then the conversation: a reservation alone does not confirm acceptance or completion.
4. If the connection drops, keep editing the draft or switch to Local. The last update can be stale; the run may still be active. Reconnect and inspect the conversation before retrying. For an unconfirmed start, keep the same target, message and settings to check the same request. Do not submit a different request as a status check.
5. Desktop follows a restarted server to its new socket. If the node stays offline, refresh the registration as above. For a legacy or expired session, confirm the host and run `nodes renew "$id"`, then choose **Check again**. For a host key or environment mismatch, stop and verify the machine and database with the owner. Do not accept an unexpected identity. After registration changes, open **Search** and run **Refresh environments**. This works even for the first node. If a destination menu is available, you can also refresh there.

### Recover a disconnected workspace

1. Match the node ID with `nodes list`. Check Local and a second environment independently. A stale list is the last verified view, not evidence that work stopped. Closing Desktop or losing SSH does not stop an independently running server.
2. For a dropped tunnel, let Desktop reconnect. It stops after eight consecutive failures. It starts over when the computer resumes or unlocks or the network returns, and tries once when the window gains focus. **Reconnect** starts at once. Check `nodes status "$id"` independently. If status succeeds, compare the active run count with the conversation on that node after the stale indicator clears. A new tunnel alone does not verify the list. The client checks the saved cursor and requests a new snapshot for that node if the journal has a gap, the epoch changed or the proof fails. Do not clear the profile or edit the journal.
3. After a restart, wait for Desktop to find the new socket. This also updates the registration that `nodes status` reads. If status still fails, use `nodes probe "$route"`. Confirm the same ID and supported version before `nodes refresh "$id"`, then check status and **Refresh environments**. A restart can interrupt work. Check [server recovery](../adr/0133-continue-interrupted-runs-when-the-server-starts.md) before retrying. For a trust, session or protocol error, stop and follow [If it fails](#if-it-fails) instead of repeatedly reconnecting.
4. For an existing chat, look for the accepted input in the same conversation before resending. For a new chat, reopen the original draft on the same node, project and group. Without editing the draft or changing settings, use **Send** to check the original reservation. If it is missing, Desktop can submit that same request. Verify the first input and the run outcome separately. Never paste an uncertain request into a new chat to check its status.
5. Count completed reconnects in Desktop when the affected node's stale list becomes verified again. In the renderer console, `workspace.disconnected` marks a detected outage and `workspace.recovered` marks the first verified update after it, not a tunnel attempt. These events do not identify the node. For slow sends, time the first update and input receipt at the client. A remote Desktop watch sends no recovery reports to Local or to the owning server. Use the [owning server's trace](read-the-server-trace.md#steps) only to compare event-loop stalls, database waits and execution in the same window.

To reproduce without a personal profile, use a non-root account with OpenSSH and run these checks from the repository root:

```sh
HARNESS_TEST_SSHD=1 bun test --isolate=modules ./apps/desktop/src/desktop-nodes.test.ts ./apps/desktop/src/desktop-recovery.test.ts
bun test --isolate=modules ./apps/web/src/App.environments.browser.test.ts ./apps/web/src/App.start-recovery.browser.test.ts
```

The transport checks use disposable servers and keys. They drop a tunnel with a receipt in flight, hold teardown while another node serves a read and verify one execution after reopening. To exercise a server restart, an offline start and a forced exit of the process that owns a tunnel, run `HARNESS_TEST_SSHD=1 bun test --isolate=modules ./apps/desktop/src/node-recovery.test.ts ./apps/desktop/src/node-outage.test.ts ./apps/desktop/src/ssh-tunnel.test.ts`. The browser checks exercise the editor and **Send** with a controlled preload bridge, including a changed default model during an outage.

### Start a remote thread

Use a trusted node with Git, its own GitHub and provider credentials and an accessible `next` branch on `origin`. For a clone, the node needs a ready `gh` login. A start from an HTTPS `github.com` origin uses the credential that Git on the node already has. If no configured helper has one, it uses the same `gh` login. It does not switch to `gh` after a helper refuses, fails or stops responding. Askpass programs are not used. Any other origin needs noninteractive Git access on the node. Use a single fetch URL. Use a checkout without Git replacement refs. Do not forward credentials or an SSH agent. If a registration predates node sessions, verify the destination and run `nodes renew "$id"` once against an updated server.

1. List projects and select a GitHub repository. Use a new private directory outside the checkout for this request. The examples use `jq`.

   ```sh
   umask 077
   request=$(mktemp -d)
   nodes projects "$id"
   nodes prepare-project "$id" OWNER REPOSITORY > "$request/project.json"
   cat "$request/project.json"
   ```

   Verify the environment ID, repository and node path. Preparation reuses a unique matching project, registers a matching Git root in the default folder or clones there. It does not overwrite an occupied destination. If clone confirmation is lost, list again before preparing the same repository. Inspect unexpected or partial folders on the node.

2. Choose a model, thinking level and speed supported by this node. Write the task in a private file named `task.txt` inside the request directory, not in a shell command or a process argument. Save the exact draft and generate the input ID **once**, before sending anything. Use a new directory for each distinct task.

   ```sh
   jq --arg model "$model" --arg thinking "$thinking" --arg speed "$speed" \
     --rawfile text "$request/task.txt" \
     '. + {$model, $thinking, $speed, $text}' "$request/project.json" > "$request/draft.json"
   nodes project-intent < "$request/draft.json" > "$request/intent.json"
   input=$(jq -er .inputId "$request/intent.json")
   nodes start-project "$input" < "$request/draft.json"
   ```

3. Save the returned `threadId` as `thread`. Read the current state without submitting again:

   ```sh
   nodes project-status "$input" "$thread" < "$request/draft.json"
   ```

   `Reserved` is not acceptance. `Accepted` confirms the first input, not the outcome of the run. Check `status` separately. `Failed` reports a startup failure. For `Unknown`, a lost reply or an interrupted command, check the same node. If you have no thread ID, repeat only `start-project` with the saved input ID and unchanged draft. It may retry a failed start. Never generate a second intent for an uncertain write. A retry keeps the chosen commit once its SHA is pinned in the start reservation, even if `origin/next` has advanced. If the node stops after fetching but before persisting the pin, a retry may fetch again and choose a different commit.

The node creates a new branch and worktree for every new thread. A remote coordinator must use `checkout: "new"` and `base: "origin/next"` when starting another thread. Disconnecting does not cancel it. If the node reports a changed worktree, inspect it before retrying. Do not delete changes, branches or lock files to force recovery.

### Install a new service

Use only on a fresh Linux account installation with GNU coreutils, a running systemd user manager, `systemctl` and `busctl`. The service starts now and at login, independently of Desktop. Availability after logout and at boot depends on user lingering, which the host's administrator controls. The installer reports it but neither changes that policy nor uses sudo. The service keeps the absolute entries of the account's trusted noninteractive PATH. Include the locations of tools such as `gh` there before installing.

Use a trusted build for the target architecture. For development, run `bun run build:native` in a trusted matching Linux checkout. Supply the resulting `apps/cli/dist/native/harness` and `runtime/rg` to the client in the same layout. Keep the files in directories you own, without symlinks or group or other write access. The client does not download a release or establish the build's provenance. Allow temporary space on the client for one private copy of both files, at most 352 MiB.

Place a private `manifest.json` (mode `0600`) beside `harness`. Set `version` to the exact value from the trusted build's `harness --version` without the `harness v` prefix, `arch` to `aarch64` or `x86_64`, and `harness` and `rg` to their 64-character lowercase SHA-256 digests. Obtain these values from the trusted build, not from an unverified download. For example, on that build host, from the native output directory:

```sh
./harness --version
uname -m
sha256sum harness runtime/rg
```

After checking the manifest and confirming permission to start a service, run on the client:

```sh
nodes install "$route" /private/path/native/manifest.json --start-service
nodes probe "$route"
```

An existing compatible server returns `installed: false` without an upload or restart. A new installation returns `installed: true` only after the server answers. A missing user manager is reported before any upload. Both results include `expected.afterLogout`, `expected.afterReboot` and `actions`. With `afterLogout: Stops`, the new service ends soon after the last session of that user closes, which can be the installer's own. The installer never upgrades an existing CLI or takes over an existing database. Do not run the internal provisioning or pairing commands directly.

### Check a node without an active login

A running service is not proof of this. `Enabled` means that the service starts with the user manager, and without lingering that manager runs only while the user has a session.

1. Run `nodes status "$id"` and read each field of `expected` on its own:

   | Field | Value | Meaning |
   | --- | --- | --- |
   | `afterLogout` | `KeepsRunning` | The server runs as the service and lingering is on. |
   | `afterLogout` | `Stops` | Lingering is off. The service ends after the last session. |
   | `afterReboot` | `Starts` | The service is enabled and lingering is on. |
   | `afterReboot` | `WaitsForLogin` | The service is enabled, but only a login starts the user manager. |
   | `afterReboot` | `DoesNotStart` | The service is not enabled. |
   | Either | `Unknown` | The service process was not confirmed, the host did not answer or has no supported user service. Do not assume either outcome. Do not stop the server on this basis. |

2. Follow `actions` with the node's owner. Changing lingering is a host policy and needs an administrator. Run the command again afterwards.
3. These values are predictions from the configuration. To prove the behavior, get the owner's permission to close every session or to reboot, and finish active runs first. Any SSH connection is a login and can start the service, so compare times instead of checking only that it runs. On the node, read `systemctl --user show 'harness-*.service' --property=Id,MainPID,ActiveEnterTimestamp` before and after. After a logout of more than a minute, the process ID and time must be unchanged. After a reboot, the time must be earlier than your first login.
4. Before you log in any other way, start a small [remote thread](#start-a-remote-thread) in a private repository. Git access is proved once `project-status` returns `acceptance: Accepted`. The provider account is proved only when it also returns `status: Done` without a `reason` and the thread shows the model's reply. With `status: Failed`, read `reason`: `ProviderUnavailable` points to the provider, but `RunInterrupted` or `ThreadStoreFailed` does not. No failed run proves that the provider works. `InvalidAccount` from `prepare-project` means that `gh` is not ready. A ChatGPT login needs an unlocked Secret Service, which a host without a desktop login may not provide after a reboot. An encrypted home directory can also block the start.

## Verify

Compare the ID, protocol and capabilities from the probe with the listed descriptor. Check the launch mode, startup state and active runs in status, then wait for the connected thread count. A new service should report `Service` and `Enabled`. Neither covers logout or a reboot; see [Check a node without an active login](#check-a-node-without-an-active-login). A saved descriptor is not a live status check. No command falls back to the local server.

For a disposable loopback test as a non-root user with OpenSSH installed, run `HARNESS_TEST_SSHD=1 bun test ./apps/desktop/src/node-management.test.ts`. It uses a forced command and temporary keys, not a real service manager. To exercise project preparation, lost replies and independent histories on two disposable nodes, run `HARNESS_TEST_SSHD=1 bun test ./apps/desktop/src/remote-projects.test.ts`.

## Back out

Stop each monitor with Ctrl-C. Run `nodes remove "$id"` and then `nodes list`. This removes the local registration only. It does not close other clients, revoke a session, stop the node, interrupt runs or remove remote data. The private session in `~/.harness/nodes/nodes.sqlite` is not separately encrypted. Protect that directory and its backups. For exposure, see [session revocation](watch-an-ssh-workspace.md#back-out).

Removing the service is a separate operation. Only with explicit permission, have the owner use the CLI that installed the service on the node. For `nodes install`, use `~/.harness/node/harness`. For an existing PATH installation, use its `harness` executable. Use the same account, `HARNESS_DATABASE` and `XDG_CONFIG_HOME` as the registration, leaving overrides unset if the service uses the defaults. Run `service status` with that CLI, confirm the intended service and check for active work before running `service uninstall`. This stops the service but retains the database and binaries.

A failed start can leave a `threads.sqlite.server-owner` lock file even after rollback removed the empty database and unit. Discovery reports this partial state as `Unavailable`. Inspect the account and service before further setup. Do not delete an owner lock to force a retry.

## If it fails

| Symptom | Cause | Action |
| --- | --- | --- |
| `HostKey`, `Authentication`, `Untrusted`, `Unsafe` or `Configuration` | SSH trust, login or file ownership failed | Verify the host key with the owner and inspect permissions. Do not bypass checks. |
| `ServerOutdated` | Unsupported platform, command or contract | Check the server and CLI versions. No automatic upgrade occurs. |
| `Unavailable`, `Connection` or `Timeout` | The service, route, socket or manager may be unavailable | Inspect the existing installation first. Probe and refresh after a confirmed restart. |
| `EnvironmentMismatch`, `Unauthorized` or `Pairing` | The expected authority or session could not be proved | Stop. Confirm the host, database ID and session history before considering renewal. |
| `UserManager` | The host has no reachable systemd user manager. Nothing was stored or started | Check `systemctl --user show --property=Version` in an SSH session of that account. |
| `RepositoryUnavailable` from a start | Git on the node was refused, or cannot read the project folder | Check `gh auth status` and the account's access for HTTPS, or the key with `ssh -T git@github.com` for SSH. If a Git credential helper on the node refuses, fails or has an outdated credential for `github.com`, have its owner fix that helper. Do not work around it with another login. Then repeat the same start. |
| `RemoteUnavailable` from a start | The fetch failed for another reason, such as the network, TLS, a renamed repository or an unknown SSH host key | On the node, run `GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= git -c credential.helper= ls-remote origin refs/heads/next` in the project and read the error. Over HTTPS this asks no helper, so `could not read Username` means that the network and TLS work. Do not renew a login for this reason alone. |
| `Artifact` or `InstallFailed` | Verification failed or the service could not be prepared | Check the trusted manifest, architecture, manager and disk space. |
| `InstallUnconfirmed`, cancellation or lost reply | The service may have started | Inspect the node's files, user service and private publication. Probe again. Do not replay installation or delete anything on the basis of a lost reply. |
| `Duplicate`, `NotFound` or `Conflict` | The registration already exists, is absent or changed during verification | List again and confirm the intended ID. |
| `Storage`, `Corrupt` or `InvalidDestination` | The registry or destination could not be read or saved safely | Check storage and permissions. Preserve the private files for recovery. |
