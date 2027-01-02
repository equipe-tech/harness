# ADR-0160: Draw on attached images before sending

**Date:** 2027-01-02

**Status:** Accepted

## Context

A screenshot often needs an arrow or a word before the model can tell which part the user means. The composer showed attached images only as thumbnails, so the user had to mark them in another app and attach them again.

T3 Code solves this with an annotation layer over its image preview. Its draft keeps the file locally and uploads it later. Harness uploads each image when the user adds it, and the message holds a chip that points to the image by its key and `File`.

## Decision

We will port the annotation layer of T3 Code and replace the attachment in the draft only after the marked image is uploaded.

1. One [viewer](../../../apps/web/src/workspace/components/DraftImageViewer.ts) opens a draft image, zooms it and holds the drawing. The app owns it for threads and side chats, and New chat owns its own. It is not part of a composer, so a question that replaces the composer keeps the drawing.
2. Marks are vectors in the pixel space of the image. [Export](../../../apps/web/src/workspace/markup-export.ts) decodes the original with its EXIF rotation, paints the marks at full size in its color space, and keeps JPEG and WebP. Other types become PNG. A result above the attachment limit is compressed again.
3. The draft keeps the original attachment until the upload succeeds. [One update](../../../apps/web/src/workspace/replaced-images.ts) then changes the file, the attachment ID and the chip, under the same key. A failed save keeps the marks and the original.
4. Undo in the message field maps an earlier `File` to the marked one, so it never restores a chip for an image that the draft no longer has.

## Alternatives considered

- **Keep the original and attach a second image.** It uses two of the four places and leaves the model to guess which image matters.
- **Send the marks as text or vectors.** Providers accept images, not a drawing layer.
- **Mark the draft image as uploading during the save.** Sending would wait, but a failed or canceled save would have to restore the earlier state.

## Consequences

Marks are part of the pixels after a save. A second drawing starts from the marked image, and the original cannot be restored from the draft. The original upload stays in the attachment store without a reference from the message. An animated GIF becomes a still PNG of its first frame.

## References

- [ADR-0073](0073-deliver-images-with-cell-results.md) and [ADR-0141](0141-show-the-images-an-agent-viewed.md)
- [T3 Code at `4f198a3`](https://github.com/pingdotgg/t3code/blob/4f198a36d7e267ad41c2972737eb818e72044c96/apps/web/src/components/chat/ImageAnnotationOverlay.tsx) (MIT)
