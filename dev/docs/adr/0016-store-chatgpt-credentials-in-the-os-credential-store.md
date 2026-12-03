# ADR-0016: Store ChatGPT credentials in the OS credential store

**Date:** 2026-12-03

**Status:** Accepted

## Context

[ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md) calls for Harness to own the ChatGPT OAuth sign-in for the Codex provider. The sign-in must survive process restarts without storing reusable tokens in the thread database or the project.

## Decision

`packages/provider-codex` stores one ChatGPT credential as JSON in `Bun.secrets` under the service `harness` and name `chatgpt`. It owns sign-in, refresh, and deletion. Harness uses the public Codex CLI OAuth client ID, as pi does. The client ID is not a secret.

## Alternatives considered

- **A file with mode `0600`.** A file works in headless environments without a credential service. Harness would have to manage file permissions and would leave raw tokens in a file that could be copied or included in backups.
- **Share the Codex CLI's `~/.codex/auth.json`.** Both clients would rotate the same refresh token. Either client could invalidate the other's saved credential.

## Consequences

The credential stays in macOS Keychain, libsecret on Linux, or Windows Credential Manager. There is no file fallback. Headless Linux still needs an available and unlocked Secret Service even when the operator signs in with a device code. Tests use an in-memory store, so CI needs neither a credential service nor a ChatGPT account.

Refreshes share one operation within an auth layer. If the OS credential store rejects a write, Harness keeps the rotation in memory and retries the write on the next access request only if the saved credential still matches the one the rotation replaced. On a refresh rejection, Harness re-reads the store and deletes the saved credential only if it still has the rejected refresh token. `Bun.secrets` does not coordinate token rotation across processes. Avoid changing the sign-in from multiple processes at once.

## References

- [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), item 9.
- [Credential store](../../../packages/provider-codex/src/credential-store.ts).
- [pi's Codex OAuth flow at `d1b37c4`](https://github.com/earendil-works/pi/blob/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/ai/src/auth/oauth/openai-codex.ts).

## Notes

- 2026-12-03: [ADR-0017](0017-serialize-chatgpt-credential-changes-across-processes.md) serializes credential changes across processes with a lock file. The advice to avoid concurrent changes no longer applies.
