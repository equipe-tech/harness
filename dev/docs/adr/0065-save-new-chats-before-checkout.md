# ADR-0065: Save new chats before checkout

**Date:** 2026-12-14

**Status:** Accepted

## Context

New chat used to wait for checkout placement, instructions, skills and first submission before it could open a thread. Navigating away could interrupt the request during placement. A local placeholder alone would neither survive a reload nor give the server the first input.

## Decision

Save the thread ID and first request before checkout when `CreateThread` specifies `background: true`. The server owns the work from that point. The CLI and other callers that omit the flag still wait for submission.

1. The app owns the request across navigation. Only the originating submission can open the returned ID.
2. Reserve one ID per input in `thread_starts`. A matching retry reuses the ID. A different request cannot replace a pending or failed start.
3. Show the start in workspace and thread reads without a working directory or run ID. Hold back the composer until the first submission succeeds. Keep checkout validation, allocation cleanup, prompt construction and branch ownership in the existing placement flow.
4. Save the final checkout under the reserved ID. After submission, remove the start and publish the history. On failure, retain the request and reason for retry or confirmed deletion. At startup, resume unfinished requests using any saved checkout and input receipt.

## Alternatives considered

- **Keep the browser request alive until submission.** This fixes navigation cancellation but still delays opening the thread and listing it on other clients.
- **Save the project directory as a temporary checkout.** Other operations could run in the wrong working directory or use incomplete instructions.

## Consequences

A reservation acknowledges storage, not provider acceptance. Until submission, the database holds the request, including attachment IDs and unresolved mentions. A process crash during Git allocation can still leave a checkout for manual inspection. Recovery never assumes that an unrecorded path belongs to a thread.

## References

- [Server startup and submission](../../../apps/server/src/thread-startup.ts)
- [Thread catalog starts](../../../packages/thread-runtime/src/thread-starts.ts)
- [Branch naming after input submission](0060-name-automatic-branches-after-input-submission.md)
