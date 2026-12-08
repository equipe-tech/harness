# ADR-0036: Connect several accounts per provider

**Date:** 2026-12-08

**Status:** Accepted

**Amends:** [ADR-0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md) on the number of saved ChatGPT credentials, and items 1 to 3 of [ADR-0018](0018-bind-each-run-to-its-provider-account.md) on the account that serves a run.

## Context

Harness serves each provider through one account. The Codex provider saves one ChatGPT credential under `harness/chatgpt`. The Claude provider runs the `claude` CLI with its default configuration directory, so it uses the account of the CLI sign-in. A subscription account that reaches its usage limit stops every thread of that provider until the limit resets.

The Claude CLI keeps its sign-in per configuration directory. `CLAUDE_CONFIG_DIR` selects the directory, and Claude Code 2.1 or later stores each directory's credential in its own OS credential store entry. `claude auth status --json` reports the email and organization of the sign-in in a directory. [Orca](https://github.com/stablyai/orca/tree/594fe53b6e3) connects several Claude accounts through separate configuration directories and several Codex accounts through separate `CODEX_HOME` directories.

ADR-0018 binds each run to the account that served its first request and refuses any other account during the run. The quota ledger of [ADR-0026](0026-project-meters-from-quota-observations-and-history.md) already keeps observations per provider and account.

## Decision

Each provider keeps an ordered list of connected accounts. A thread can name the account it prefers, and the agent loop moves a run to another connected account of the same provider when its account reaches the usage limit.

1. A provider lists its connected accounts with a key, a label, and the provider name. The first account is the provider default. The key is the same value that `AccountBound` and `ProviderAccountBound` carry.
2. The Codex provider saves one credential per ChatGPT account. Each credential uses its own `Bun.secrets` entry, `harness/chatgpt:<account ID>`, and the entry `harness/chatgpt-accounts` keeps the ordered list. A credential saved under `harness/chatgpt` by an earlier version stays in place and counts as the first account until a change writes the list. The key is the ChatGPT account ID, and the label is the email claim of the ID token when the token has one.
3. The Claude provider uses one configuration directory per account. The default directory of the CLI is the first account. Each added account gets a directory under `~/.harness/claude-accounts/`. The provider identifies the account of a directory with `claude auth status --json` and derives the key from the organization ID and the email. Harness never reads Claude credentials.
4. The thread settings gain an optional `account`. A thread without an account uses the provider default.
5. At the first request of a run, the loop chooses the account. It takes the account that the input requires under [ADR-0031](0031-delegate-tasks-to-worker-threads-through-thread-history.md), then the account of the thread settings, then the provider order. It skips an account whose quota ledger holds an unexpired window at 100 percent, unless every account has one. The loop commits `ProviderAccountBound` before the request and sends the account in `ModelRequest.account`.
6. When a response fails with `UsageLimitReached`, the loop commits `ProviderAccountBound` with the next connected account of the same provider and `fallbackFrom` set to the account that failed. It then sends a new request from the committed history, as a retry under [ADR-0021](0021-retry-transient-model-request-failures.md) does. The loop tries each account at most once per run. When no account remains, the run pauses with the original failure.
7. The latest `ProviderAccountBound` of a run names its account. A provider that receives an account that is no longer connected fails with `AccountChanged`, and the run ends as ADR-0018 describes.

## Invariants

- No model request goes to an account that is not connected to Harness.
- A run changes its account only after a `UsageLimitReached` failure, and the history records each change with `fallbackFrom`.
- A run never returns to an account that reached its usage limit during that run.
- The thread history and the thread database store account keys, never credentials.

## Contract

- `ModelProvider` gains an optional `accounts` effect that lists `ProviderAccount` values.
- `ModelSettings` and `ThreadSettings` gain an optional `account`.
- `ProviderAccountBound` gains an optional `fallbackFrom`.
- `QuotaLedger` gains `limited`, which returns the accounts of a provider with an unexpired window at 100 percent.
- `GetNewChat` returns the connected accounts. `CreateThread` and `UpdateThreadSettings` accept an optional account, and an unknown account fails with `InvalidAccount`.

## Rollout

The first start after the upgrade reads the existing `harness/chatgpt` entry as the first ChatGPT account. The first sign-in, sign-out, or default change writes the list and keeps that entry under its current name. A rollback to an earlier version still finds `harness/chatgpt` while that account stays connected.

## Alternatives considered

- **One active account per provider.** A switch would move every thread at once and stop the runs that the switch ends under ADR-0018.
- **End the run at the usage limit and start a new run on another account.** The model would lose the tool calls and results of the open run, or the loop would need a synthetic input to continue.
- **Share `~/.codex/auth.json` or copy Codex homes as Orca does.** ADR-0016 rejects a shared refresh token, and Harness does not run the Codex CLI.
- **Read the Claude credential from the OS credential store.** The Claude provider README states that Harness does not access the sign-in credentials, and the CLI can change its storage format.

## Consequences

A thread sends its history to every connected account of its provider that the fallback reaches. A user who keeps work and personal accounts apart must not connect both to Harness.

A fallback to a Claude account starts a new CLI process and imports the history, so the prompt cache of the previous account does not apply. A fallback to a Codex account also starts without a cached prefix.

The loop skips an exhausted account only when its provider reported the window at 100 percent. Otherwise, the first request of each new run can reach the exhausted account again and fall back after it fails.

Codex reads two `Bun.secrets` entries per credential lookup. Claude starts `claude auth status` for each directory when it lists accounts, and caches the result for 30 seconds.

## References

- [ADR-0016](0016-store-chatgpt-credentials-in-the-os-credential-store.md), [ADR-0017](0017-serialize-chatgpt-credential-changes-across-processes.md), [ADR-0018](0018-bind-each-run-to-its-provider-account.md), [ADR-0021](0021-retry-transient-model-request-failures.md), [ADR-0026](0026-project-meters-from-quota-observations-and-history.md), and [ADR-0027](0027-share-thread-settings-updates.md).
- [Model provider contract](../../../packages/agent-loop/src/model-provider.ts).
- [Credential store](../../../packages/provider-codex/src/credential-store.ts) and [Claude accounts](../../../packages/provider-claude/src/claude-accounts.ts).
- [Orca at `594fe53b6e3`](https://github.com/stablyai/orca/tree/594fe53b6e3), MIT license, for the separate Claude configuration directories. Harness copies no Orca code.
