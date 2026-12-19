# ADR-0078: Bind a lone Claude account at launch

**Date:** 2026-12-19

**Status:** Accepted

**Issue:** [PR #246](https://github.com/equipe-tech/harness/pull/246)

**Amends:** Item 5 of [ADR-0036](0036-connect-several-accounts-per-provider.md) for automatic selection with only the default Claude CLI configuration.

## Context

Claude sign-in can depend on the working directory. Listing accounts in a new directory and verifying the chosen account at launch can start two identical CLI checks. When the default configuration is the only candidate, quota selection cannot choose another account.

The server can generate a title from the first input. A title that uses the conversation provider needs the account that received that input.

## Decision

For a new run with only the default Claude configuration and no required or preferred account, let the launch check identify the account. Use the [first-request binding protocol](0018-bind-each-run-to-its-provider-account.md) to commit the identity before model work starts.

1. The loop asks the provider whether it can bind at launch. A managed entry or a failure to inspect the accounts directory keeps the ordinary selection path.
2. The Claude provider checks the current sign-in from the thread directory. It can use the result to populate an absent listing if the default configuration is still the only candidate. Later launches always check the sign-in again.
3. When the CLI reports an account, the provider emits `AccountBound` first. The loop commits `ProviderAccountBound` before reading the rest of the stream. Only then may the runtime hand the input to naming and the provider start or resume a model session.
4. A failed check stops the request. A CLI that reports no account can still return its own response. The runtime preserves its first event and reports the handoff without an account.

Existing bindings, required accounts, explicit choices and quota fallback keep the rules in ADR-0036.

## Alternatives considered

- **Share a home directory scan across projects.** A project can resolve a different identity.
- **Reuse a recent launch check.** A sign-in can change between requests.
- **Verify before saving the input and reuse that result at launch.** Loading instructions and committing history can separate that check from the launch.

## Consequences

A first request can enter the provider with an empty account field. The existing account event remains the durable record for recovery. A failure before binding leaves no account in the run history. The provider must keep model work lazy until the loop consumes the binding.

## References

- [Account selection](../../../packages/agent-loop/src/run-account.ts)
- [Claude provider](../../../packages/provider-claude/src/provider-claude.ts)
- [Run observation](../../../packages/thread-runtime/src/run-observation.ts)
- [Thread naming tests](../../../apps/server/src/thread-naming.test.ts)
