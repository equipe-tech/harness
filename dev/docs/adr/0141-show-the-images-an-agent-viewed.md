# ADR-0141: Show the images an agent viewed

**Date:** 2026-12-31

**Status:** Accepted

**Amends:** [ADR-0073](0073-deliver-images-with-cell-results.md) on reading cell images from the browser, and [ADR-0062](0062-scope-message-file-previews-to-the-thread.md) on the media types of a preview.

## Context

A cell can deliver images to the model. The history keeps their references, but the conversation did not show them, so the user could not see what the agent saw. File previews covered raster images only. A screen recording could only be downloaded.

## Decision

The work entry of the timeline carries the images that its cells delivered, and the browser shows them as thumbnails beside the summary of that work.

1. Each reference includes the sequence of the `ToolCallFinished` event that delivered it. `GetThreadAttachment` accepts that sequence. The server then looks at that one event of the requested thread and at nothing else. Without a sequence, it searches the inputs of the thread as before.
2. The browser reads the last four images of a work entry. The user asks for the others.
3. A preview plays MP4, WebM, Ogg and QuickTime video, and common audio types, from a blob URL. The content security policy allows `blob:` for media. The size limit and the path rules of ADR-0062 also apply to these files.

## Alternatives considered

- **Search all tool results for the attachment ID.** A long thread would need a scan or another index for each image.
- **Serve media over an HTTP route with range requests.** This would support larger files, but it needs a second authorization path for a browser element that cannot send the session.

## Consequences

A video above 10 MiB still has no preview. Whether a QuickTime file plays depends on the codecs of the browser, and a file that fails offers the download. The timeline carries image references but never image bytes.

## References

- [Attachment read](../../../apps/server/src/sent-attachment.ts)
- [Timeline projection](../../../apps/server/src/timeline.ts)
- [File preview](../../../apps/web/src/workspace/message-file-preview.ts)
