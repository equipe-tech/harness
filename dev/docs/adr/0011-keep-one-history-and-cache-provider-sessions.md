# ADR-0011: Keep one history and cache provider sessions

**Date:** 2026-12-02

**Status:** Accepted

**Supersedes:** [ADR-0008](0008-separate-threads-from-provider-threads.md)

## Context

[ADR-0008](0008-separate-threads-from-provider-threads.md) kept a native conversation in each provider and sent it summaries of the runs that it had not seen.
Under [ADR-0009](0009-own-the-agent-loop-and-call-providers-as-models.md), Harness owns the history, so a provider conversation is a second copy of it.
A warm provider session still saves cost. A parked Claude process keeps its prompt cache, and the Codex backend keys its cache on a session ID.
`pi-claude-cli` treats each Claude process as a disposable cache of the pi history, never as a second ledger.

## Decision

The thread history is the only record of a conversation. A provider session is a cache that the server can discard at any time.

1. The history stores messages in one provider-neutral form: text, thinking, tool calls, and tool results.
2. A provider session records a hash and the length of the history prefix that it acknowledged, and its launch signature: model, system prompt, and working directory.
3. A model request reuses a session only when the history extends that prefix and the signature matches. Otherwise the server retires the session and builds a new one from the history.
4. A new Claude process receives the history as structured messages. If the CLI refuses the import or predates it, a history without tool results goes as one labeled text message. A history with tool results fails the request as `ProviderUnavailable`, so tool output never reaches the model as user text. A history that the structured format cannot represent, such as tool calls from another provider, still goes as one labeled text message.
5. Signed thinking is replayed only to the model that signed it, in its original message. Other thinking is replayed as text.
6. A tool call ID that a provider rejects is rewritten in the request only. The stored history keeps its IDs.
7. Harness never uses a provider's own resume or compaction. A compaction appends a summary item that moves the start of the model context. Older items stay stored, and the next request starts a new session.

## Alternatives considered

- **A native conversation per provider with handoffs, as in [ADR-0008](0008-separate-threads-from-provider-threads.md).** Two records can disagree, and a handoff summary loses detail.
- **A new provider session for every request.** It is correct but pays a process start and a history import each time.

## Consequences

A model or provider switch keeps the full history, with the loss limited to thinking signatures.
A warm Claude process holds memory while it waits. The pool needs a limit and an idle timeout tied to the prompt cache lifetime.
The history import depends on CLI behavior that is not documented, so it needs a fallback and a test against the real CLI.

## Later clarification

2026-12-04: Item 4 applies when the Claude CLI refuses structured import or predates it. Silence is not a refusal. If the CLI takes more than 30 seconds to confirm a history frame or resolve a model alias for signed thinking, the provider retires the process and reports `InactivityTimeout`. The agent loop can retry with a new process under [ADR-0021](0021-retry-transient-model-request-failures.md).

2026-12-10: The server keeps one model provider for each working directory for its whole lifetime. A provider built for each thread ownership retired the parked Claude process when a run ended, so every later run imported the history into a new process. The Claude CLI adds account and date context to the first live prompt of each process, so an import never repeats the prefix of a live process and rewrites the whole prompt cache. A parked process now outlives its run, up to the pool limit of four per working directory and one hour of inactivity.

On 2026-12-19 the server added a limit of eight idle Claude processes across run providers. A limit per working directory alone allowed a process to stay resident for every directory visited in the last hour. The four per directory and eight per server limits apply to idle processes. A process waiting for tool results belongs to the ongoing run. Evicting it to admit a fifth thread forced a history import in the middle of a tool round and paused the run on versions that cannot import tool results. The loop releases an unfinished exchange when it stops running the thread. An evicted thread imports its committed history when it resumes.

On 2026-12-20 the server limited reuse of directory routers to the 128 most recently used directories and any additional directories that active thread owners still need. Keeping a router until server shutdown retained a provider graph for every worktree ever visited. Evicting the oldest router unconditionally could interrupt a run or discard a warm CLI process. Thread ownership now protects the router during a run, and the server owns Claude run sessions separately by directory and thread ID. Rebuilding the router preserves the session limits, pending billing restrictions and ongoing retirements. Codex shares its account service across routers on the same server so a pending credential rotation survives eviction.

On 2026-12-25 [ADR-0115](0115-repeat-the-live-claude-prefix-on-import.md) made an import repeat the prefix of the live process while the server still holds the launch record of the thread. The 2026-12-10 note above describes the cost only without that record.

## References

- `pi-claude-cli` conversation synchronization: [`docs/CONTEXT-POLICY.md` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/docs/CONTEXT-POLICY.md#conversation-synchronization).
- `pi-claude-cli` process pool: [`src/claude-process-pool.ts` at `b410260`](https://github.com/dmmulroy/pi-claude-cli/blob/b4102609d865b688cb2885e0c7dd73a3206f9b67/src/claude-process-pool.ts).
- pi compaction: [`packages/coding-agent/src/core/compaction` at `d1b37c4`](https://github.com/earendil-works/pi/tree/d1b37c4a9e473203244dec74d1beb49cf35bf85a/packages/coding-agent/src/core/compaction).
