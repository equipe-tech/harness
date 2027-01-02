# Watch a workspace over SSH

Use the [private transport](../ARCHITECTURE.md#private-ssh-transport) to check a running Linux node from a trusted local checkout. The monitor reads status and follows the thread count. It does not start the node, execute commands there or open a window.

For assisted pairing and socket changes without a file transfer, use [Manage an SSH node](manage-an-ssh-node.md).

## Before you start

- Obtain permission to pair with the node. A session grants full workspace access even though the monitor only reads. Use trusted checkouts with dependencies installed and the repository's Bun version. Run commands from the repository root.
- Use an account that can reach the server's private Unix socket. The SSH server must permit local stream forwarding. Some OpenSSH versions also require local TCP forwarding permission for Unix sockets. Do not change server policy to run this check.
- Use a direct DNS name or IPv4 address, an explicit SSH port, a noninteractive private key and a dedicated known-hosts file verified out of band. For a nonstandard port, the host entry uses `[host]:port`. The system client at `/usr/bin/ssh` ignores user and system SSH configuration, including aliases, jump hosts and additional forwards. It will not use an agent, prompt or enroll a key.
- The known-hosts file must be a regular file in a directory you own. You must own the file too. Neither may be writable by group or others. Every ancestor must belong to you or root and deny group and other writes, except for root-owned sticky `/tmp` or `/private/tmp` above that directory. Use a normalized absolute path without symlinks, except for the system aliases `/tmp` and `/var` on macOS. The monitor checks the entire path before every SSH dial, including redials.

## Steps

1. On the node, as the server owner, select the running server's `HARNESS_DATABASE`. Use a new file in a directory only that user can access. The pairing command requests and redeems the link locally and refuses to overwrite a file.

   ```sh
   bun apps/desktop/scripts/pair-ssh-workspace.ts /private/path/node.json
   ```

2. Transfer that file through an approved private channel. Keep it outside the repository, never print it and remove the transfer copy from the node. Do not transfer a CLI token, session key or provider credentials.
3. Locally create a separate route file. Both files must belong to you and be readable only by you (mode `0600`). Use absolute key and known-hosts paths containing only letters, digits, slash, dot, underscore and hyphen. The port below is the SSH port.

   ```json
   {
     "host": "node.example.org",
     "user": "operator",
     "port": 22,
     "identityFile": "/private/path/node-key",
     "knownHosts": "/private/path/known_hosts"
   }
   ```

4. Run the monitor locally:

   ```sh
   bun apps/desktop/scripts/watch-ssh-workspace.ts /private/path/route.json /private/path/node.json
   ```

## Verify

Check the active run count and the first connected thread count. A reconnecting watch retains the last verified list and can resubscribe without redialing SSH. After a dropped connection the supervisor redials until eight consecutive attempts fail, waiting from 400 milliseconds up to 15 seconds between them. A verified connection restores all eight. The SSH deadline is 12 seconds per attempt, followed by a separate 10-second proof deadline. No operation falls back to the local server.

For a disposable check instead, run `HARNESS_TEST_SSHD=1 bun test ./apps/desktop/src/ssh-workspace.test.ts` as a non-root user with `/usr/sbin/sshd` and `/usr/bin/ssh-keygen`. The fixture listens only on loopback, generates temporary keys and allows no shell sessions. Without that flag the suite substitutes only the forwarding process for the live scenarios. Run `bun apps/desktop/scripts/benchmark-ssh-workspace.ts` in isolation to measure assisted enrollment, then ten alternating pairs of file and registry connections. Each sample measures a fresh tunnel through HTTP verification, the subsequent first workspace frame and ten sequential HTTP reads on that tunnel. The benchmark allows only a fixed discovery command in addition to forwarding. The node and SSH server are already running before the first sample.

## Back out

Stop the monitor with Ctrl-C. The node and its runs continue. Remove the pairing file when finished. Deleting the file does not revoke copies of its session, which lasts up to 30 days. If it was exposed, coordinate [session revocation](../adr/0042-pair-the-browser-with-a-one-time-link.md) with the node owner. With the owner's authorization, remove the database's session key file and restart the server so it creates a new key. This signs out every browser and SSH client for that database.

## If it fails

| Symptom | Action |
| --- | --- |
| Configuration or pairing failure | Check ownership, permissions, the full known-hosts path, the selected database, the exact fields and that the output file is new. |
| HostKey or Authentication | Revalidate the host and key with the owner. Never disable verification. |
| Connection, Timeout or Unavailable | Check reachability, forwarding permission and node health. A restart creates a new private socket, and this monitor does not look for it. Obtain a new pairing rather than substituting a port. |
| EnvironmentMismatch, Unauthorized or ServerOutdated | Stop. Confirm the intended database, session validity and compatible server version before pairing again. |
