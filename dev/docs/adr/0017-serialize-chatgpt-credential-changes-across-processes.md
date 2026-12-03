# ADR-0017: Serialize ChatGPT credential changes across processes

**Date:** 2026-12-03

**Status:** Accepted

**Issue:** [#9](https://github.com/equipe-tech/harness/issues/9)

## Context

[ADR-0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md) stores one ChatGPT credential in `Bun.secrets`. `Bun.secrets` offers separate reads, writes, and deletes, without a compare-and-swap.
Each `ChatGptAuth` layer serialized its own changes with a semaphore. Another process could still delete or replace the credential between a refresh's read and its save.
A sign-out could then succeed while a refresh in another process saved a rotation afterward, which left Harness signed in. A refresh could also overwrite a new sign-in from another process.
The sign-in script and a running provider are separate processes today. The local server in [ADR-0003](0003-run-agents-through-one-local-server.md) does not exist yet, so no single process can own every change.

## Decision

Every Harness process serializes its credential changes through one SQLite lock file. The default path is `~/.harness/chatgpt.lock`.

1. `CredentialLock` holds `BEGIN IMMEDIATE` on the lock file for the length of a critical section, then commits. The file stores only a count of sign-outs, never a token.
2. `ChatGptAuth` runs each of these operations inside the lock: the sign-in store check, the sign-in save, sign-out, and each access resolution, including any refresh and its save.
3. A process that finds the lock busy retries every 25 ms. After one minute, it fails with `StoreUnavailable` and the reason `LockTimeout`. A lock file that cannot be opened or used fails with the reason `LockFailed`.
4. Sign-out commits the count increment in its own critical section, then deletes the credential in a second one. A crash or a failed delete therefore never leaves a pending sign-in valid. A sign-in reads the count before it starts authorization and saves only if the count is unchanged. Otherwise it fails with `SignInFailed` and the reason `Superseded`.
5. The lock also serializes callers within one process, so it replaces the layer semaphore.

## Invariants

- A sign-out that returns leaves no credential, even when a refresh in another process started earlier.
- A refresh never saves its rotation over a credential that another process saved after the refresh read the store.
- A sign-in that started before a sign-out in any process does not save its credential.

## Alternatives considered

- **One process owns every credential change.** This option fits the local server, but the sign-in script and the probes run in their own processes today. Their writes would need an RPC that does not exist.
- **A lock file created with an exclusive open.** A crash leaves the file in place, so the next process must guess when a lock is stale. SQLite releases its file lock when the process exits, even after `SIGKILL`.
- **A generation counter beside the credential.** Without an atomic compare-and-swap in the OS credential store, a write can still land between the check and the save.

## Consequences

A refresh holds the lock during its HTTP request, so other processes wait up to the refresh deadline. Each access resolution also takes the lock briefly, even when it does not refresh.
Harness now writes one file outside the OS credential store. The file contains a sign-out count and no token.
The lock covers only Harness processes. The Codex CLI and other clients use their own credentials, as ADR-0016 requires.

## References

- [ADR-0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md) and [ADR-0003](0003-run-agents-through-one-local-server.md).
- [Credential lock](../../../packages/provider-codex/src/credential-lock.ts) and [ChatGPT auth](../../../packages/provider-codex/src/chatgpt-auth.ts).
- [Cross-process tests](../../../packages/provider-codex/src/chatgpt-auth-processes.test.ts).
- [SQLite locking, version 3](https://www.sqlite.org/lockingv3.html).
