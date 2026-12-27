# ADR-0062: Scope message file previews to the thread

**Date:** 2026-12-14

**Status:** Accepted. [ADR-0064](0064-allow-thread-linked-desktop-reports.md) supersedes item 2.

## Context

An assistant can link to source in a thread's working directory or to a report in a temporary directory. These paths name files on the server. Navigating to a file URL from the browser would target the wrong machine and give untrusted content a navigation path outside the workspace.

## Decision

The server authorizes each read and reveal by thread. The browser treats a file link as a request for a preview, never as permission to navigate to a file URL.

1. Use the authenticated workspace RPC surface. The read-only preview serves no files. Resolve relative paths against the thread working directory and verify ownership of a managed worktree under the reclamation lock.
2. Outside that directory, accept only an absolute path to an allowed report type under a system temporary root. Require a matching reference in a saved assistant message of this thread. Check file ownership where the system provides a user ID.
3. Refuse traversal, hidden and sensitive paths, symbolic links, shared hard links, nonregular files and files over 10 MiB. Reject symbolic links during resolution itself: use `O_NOFOLLOW_ANY` on macOS and walk from the filesystem root through pinned directory descriptors with `O_NOFOLLOW` on Linux. Fail closed if these guarantees are unavailable. Check the open descriptor against the directory entry before reading. Reveal selects the file or opens its containing directory, never the file itself.
4. Display text as text and raster images through scoped object URLs. Show only a sanitized, static subset of HTML in an opaque sandbox without scripts, links or network access. Use the browser PDF viewer when available. Downloads retain the original bytes.
5. Electron confines preview navigation to direct frames initiated by the workspace for inline documents and same-origin blobs. Main-frame navigation, redirects and external links retain the restrictions in [ADR-0061](0061-open-the-web-app-in-electron.md).

## Contract

`GetMessageFile { id, path }` returns `{ name, mediaType, base64 }`. `RevealMessageFile { id, path }` returns no content. Both report failures as `WorkspaceError`. Line and column are client-side positions, not part of the server path.

## Consequences

No public route maps URLs to arbitrary files. A report link identifies the current file, not a stored attachment. It can become unavailable after cleanup, and a temporary report is not readable until the assistant message is saved. HTML that relies on scripts or custom styling can differ from the downloaded original.

## Later clarification

2026-12-27: The [base prompt](../../../packages/thread-runtime/src/project-prompt.ts) tells agents to embed images and link files by absolute path, and to save files for the user where this policy can read them. The server does not search other directories for a bare file name, because it could open a different file with the same name. An inline image that cannot load shows the reason and the requested path.

## References

- [Authorization and reads](../../../apps/server/src/message-file.ts) and [access tests](../../../apps/server/src/message-file.test.ts).
- [File link](../../../apps/web/src/workspace/components/MessageFileLink.ts) and [preview isolation](../../../apps/web/src/workspace/components/MessageFileContent.ts).
