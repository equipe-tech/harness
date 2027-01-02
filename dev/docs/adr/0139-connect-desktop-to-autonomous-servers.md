# ADR-0139: Connect Desktop to autonomous Harness servers

**Date:** 2026-12-31

**Status:** Proposed

## Context

[ADR-0003](0003-run-agents-through-one-local-server.md) gives one server ownership of a database. [Desktop](../../../apps/desktop/src/desktop-server.ts) currently starts or attaches to one local server per database profile. Its window uses the web client and reaches that server through a verified private socket. A launcher that owns the server closes it on exit; a separately running server outlives the window.

A user needs to work with projects on several machines in one Desktop experience. Two machines can have the same repository, paths, thread IDs and account labels but different histories and permissions. Moving tools alone would put the connection on the critical path of every cell and leave execution dependent on the client.

## Decision

Desktop will connect directly to independent Harness servers, called nodes, and combine their projections. Each node remains the sole authority for one environment: its database and the work that runs against it. Local stays the default and requires neither a remote nor a central service.

1. Keep SQLite, history, thread authority, recovery, the agent loop, providers and their accounts, Code Mode, tools, Git, worktrees, terminals and workers together on the owning node. Reads of project files and references resolve there. Delegation, coordination and cancellation stay within that environment. A worker cannot move to another node.
2. Desktop owns connection lifetimes, routing, selection and presentation. It does not open another node's database, merge histories or run tools for a node. No cell, internal operation or commit waits for a Desktop acknowledgment. A question can still wait for user input.
3. Reuse the [workspace RPC groups](../../../packages/contracts/src/workspace-rpc.ts), [handlers](../../../apps/server/src/workspace-handlers.ts) and [client](../../../apps/web/src/workspace/services/WorkspaceClient.ts) per connection. Keep HTTP commands, uploads and WebSocket projections on the same authenticated route. Route before invoking the client, not by adding a host to every domain payload. Keep server-local IDs and the existing local browser and CLI contracts.
4. The first remote will be an independently running Linux node behind a persistent private SSH connection. SSH carries the existing server protocol, not one command per operation. Neither the tunnel nor a Desktop window supervises the remote process.

## Contract

### Identity and trust

- Give each logical database authority a persistent, opaque environment ID. Authenticate the endpoint and bind the expected ID on enrollment. Verify that binding on every connection before sending workspace data. A display name, SSH alias, host key, user, path, forwarded port, session and process ID are not environment IDs. Restart and route changes preserve identity. An independent copy must get a new identity. Refuse ambiguous or mismatched bindings rather than adopting a different database.
- Authenticate the SSH host and user and retain server authentication inside the private route. Pin connections to the intended server, with no public listener, unauthenticated fallback or port reuse on failure. Keep transport credentials out of the renderer. Never forward a local bearer, provider credential or SSH agent to another node. Scope sessions and revocation to the destination.
- Treat a node as a trusted execution host, not as trusted Desktop code. Its tools run with that host user's permissions. Render data through the local client, not by loading remote application code. A remote path is never a local file grant. Each node configures and authenticates its own accounts, skills and repositories.
- Negotiate protocol compatibility and capabilities per authenticated connection. Reject an unsupported protocol or missing required capability for that destination before mutation. A legacy local connection still uses its existing contract. Never reinterpret an unsupported remote request as a local one. Introduce branded identities and Effect Schema payloads with the first producer and consumer, not as unused additions to the local RPC.

### Routing and confirmation

- Bind each target at the user action, including work still awaiting an upload or a reply. Qualify every client reference, cache, draft, pending write, subscription, read marker and notification by environment and its native scope. For example, a thread key is `(environment, threadId)`; an input retry key is `(environment, threadId, inputId)`. A later selection cannot retarget a reply or a retry. Equal paths or IDs do not connect projects.
- A pending input is not confirmed. Preserve the original payload and input ID until the owning node returns the matching receipt or its committed history proves acceptance of that input. The receipt acknowledges storage, not completion or a provider response. A timeout or disconnect after dispatch leaves the outcome unknown. Reconcile at the same node; retry only the identical request under the same key. The [receipt lookup](../../../apps/server/src/thread-attempt.ts) rejects conflicting content and withdrawn input. Do not send an uncertain write to another node or replay arbitrary commands.
- Before a thread exists, scope creation by `(environment, inputId)` and bind the entire request. A [background reservation](0065-save-new-chats-before-checkout.md) returns the same thread ID on a matching retry. It proves neither checkout placement nor submission of the first input.
- For a new remote thread, the owning node must fetch `refs/heads/next` from `origin`, resolve the freshly fetched commit and create a **new branch and new worktree** at that exact SHA. Bind the chosen SHA to the start so recovery cannot silently change it. Reject any other placement or failed fetch, resolution or allocation. No cached ref, local branch, existing checkout, snapshot, copied changes or handoff is a substitute. Enforce this at the node, including agent-created remote threads. Local checkout choices are unchanged.

### Reconnection and partial failure

- Maintain independent connection scopes, deadlines, retry budgets and subscriptions. One slow, offline, unauthorized or incompatible node cannot delay the others. Keep its last verified projection visibly stale or unavailable, not empty or current. Do not infer termination or success from silence. An authentication or identity failure requires revalidation, not a blind retry.
- Assign a new connection generation on reconnect. Discard old-generation frames and late replies; reconcile unresolved writes against the original target. Resume only from that environment's verified [workspace cursor and matching base](../../../packages/contracts/src/workspace-sync.ts). A gap, invalid proof, changed epoch or missing base requires a fresh snapshot for that environment. Never order or combine cursors across nodes.
- Rebuild a watched detail from its own snapshot and apply patches only to their matching thread and sequence. A follower can resume after its last committed event sequence. Uncommitted text is not a cursor. Reconnect is a read, not a request to start, resume or cancel a run.
- Losing the client closes subscriptions, not the execution scope. Stopping the node is a distinct operation subject to [server recovery](0133-continue-interrupted-runs-when-the-server-starts.md). Preserve the existing local launcher's shutdown semantics; a client disconnect does not guarantee survival of a server process that exits.

## Alternatives considered

- **A central scheduler or replicated database.** Either adds a required failure domain or needs a second protocol to resolve competing writers and run ownership.
- **Remote shell tools under a Desktop loop.** Tool traffic and persistence would depend on the link, and Desktop would need the node's context and credentials.
- **An independent window per server.** This preserves isolation but cannot present one workspace with independent availability and explicit routing.

## Consequences

A disconnected node can finish work but Desktop cannot confirm its state until it reconnects. There is no global event order, atomic cross-node write, transparent failover or migration of a running thread.

The current local path provides a baseline, not a remote implementation. Environment registration and identity storage, compatibility negotiation, SSH and connection management, strict remote checkout enforcement and the aggregated UI require later changes. This decision does not add installation, provisioning, cloud or Docker infrastructure, or synchronization of skills, assets or secrets.

## References

- [Desktop origin and socket pinning](0061-open-the-web-app-in-electron.md) and [browser pairing](0042-pair-the-browser-with-a-one-time-link.md)
- [Thread authority](0114-scope-thread-authority-to-the-local-server.md) and [server-scoped execution](../../../apps/server/src/thread-execution.ts)
- [Local checkout policy](../../../apps/server/src/remote-base.ts) and [workspace journal](0099-derive-the-workspace-cursor-from-the-journal.md)
- [Client disconnect coverage](../../../apps/server/src/thread-follow.test.ts) and [local latency procedure](../runbooks/read-the-server-trace.md#compare-client-latency-with-autonomous-execution)
