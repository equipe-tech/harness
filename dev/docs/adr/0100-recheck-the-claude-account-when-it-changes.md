# ADR-0100: Recheck the Claude account when it changes

**Date:** 2026-12-22

**Status:** Accepted

**Amends:** Item 2 of [ADR-0078](0078-bind-a-lone-claude-account-at-launch.md) for the later requests of a run, and the contract of [ADR-0021](0021-retry-transient-model-request-failures.md).

## Context

[ADR-0018](0018-bind-each-run-to-its-provider-account.md) forbids a run from continuing on another account. The Claude provider enforced this rule with `claude auth status` before every model request.
Each check starts a CLI process. It takes about 0.5 seconds on an idle machine and reached its 10-second limit on a loaded one. An unfinished check paused the run as `ProviderUnavailable`, although nothing showed that the account had changed.

The Claude CLI records the signed-in account under `oauthAccount` in `.claude.json`. The organization and the email in that record produce the same account key as `claude auth status`.

## Decision

1. The provider confirms the account with `claude auth status` for the first request of a run and before each new model process. A fallback after a refused history import needs its own check.
2. Only a request that can continue on the same live process in the same run can reuse the confirmation. The provider reads the recorded account from the configuration directory it confirmed. A relative `CLAUDE_CONFIG_DIR` resolves from the CLI working directory. If the record still names the bound account, the request proceeds without a CLI check.
3. If the record names another account, is missing, or cannot be read, the provider runs the CLI check. Only that check decides whether the account changed. A failed check discards the confirmation even if the old record returns.
4. A check that times out or returns no verifiable status fails with `AccountCheckFailed`. The loop retries it within the budget of ADR-0021. A missing CLI remains `ProviderUnavailable`.

The confirmation lives with the parked process. Retiring the process discards the confirmation.

## Alternatives considered

- **Check only when a CLI process starts.** A sign-in change between two steps would go unnoticed until the next process.
- **Let a confirmed run proceed after a failed check.** A failed check can hide a real account change.
- **Watch the file.** A read before each request has no missed events and no watcher to maintain.

## Consequences

A sign-in through the Claude CLI is still detected before the next model request.
The file is not a documented interface. If its format changes, each request falls back to the CLI check.
A tool that replaces only the stored credential can leave the record unchanged. The provider does not inspect credentials. It relies on the CLI to report the change at the next check, before a new run or process can use the history.
Older versions of Harness cannot read a history that contains `AccountCheckFailed`. A [desktop backout](../runbooks/publish-desktop.md#back-out) must keep the decoder and labels for that reason.

## References

- [Recorded account](../../../packages/provider-claude/src/recorded-account.ts) and [account checks](../../../packages/provider-claude/src/claude-accounts.ts).
- [Account tests](../../../packages/provider-claude/src/claude-accounts.test.ts).
