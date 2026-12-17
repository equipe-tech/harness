# ADR-0073: Deliver images with cell results

**Date:** 2026-12-16

**Status:** Accepted

## Context

A script can obtain an image from a nested call. Printing base64 puts the bytes in text history. Returning the nested result directly would bypass the explicit output rule of [ADR-0014](0014-work-through-code-mode.md).

## Decision

Extend the existing output bridge of [ADR-0020](0020-run-cells-in-quickjs-workers.md) with a bounded image variant. The script calls `image(value)` with bytes or base64. It cannot ask the bridge to fetch a path, URL, or attachment ID.

1. Accept the same image signatures as [input attachments](0028-store-input-attachments-by-content.md). Limit a cell to four images and 2 MiB of decoded bytes in total across all observations. Invalid input or excess output throws in the cell without echoing the input.
2. Drain images with text on each observation, including a yield or partial output before an error. Save the bytes in the private attachment store under their content hash. Use a separate identity for cell images and never register it as an input upload. Even a user upload with the same name and bytes gets a different ID. Only the observing call's `ToolCallFinished.cellDelivery.images` records the ordered references. Old deliveries need no migration. A restart cannot recover undelivered output.
3. Apply the shared request budget and context estimate to both sources. Keep `AttachmentsWithheld.through` as the accepted input cutoff. The mark's own sequence covers preceding cell deliveries, so a later cell in the same run can supply a corrected image.
4. Send selected images as native tool result parts, never as new user input. A text-only model, exhausted budget, unavailable upload store, or unstructured import gets an omission note. A failed save leaves a notice outside the text preview budget. A missing committed inline blob still fails verification. Compaction and recall can name the images without reading them.

## Alternatives considered

- **A separate image event.** A crash between that event and the observing result could leave an image without a delivered tool call.
- **Transient bytes on the next request.** Provider retry, process replacement and thread replay could see different results.

## Consequences

The output bridge gains no read capability. Image delivery does not change nested call receipts, stored cell values, or the user image readback API. Blobs share the attachment store's retention policy, including unreferenced uploads after an interrupted write. The bridge cannot redact bytes the script separately includes in source or text.

## References

- [Cell output](../../../packages/agent-loop/src/cell-output.ts)
- [Thread event contract](../../../packages/contracts/src/thread-event.ts)
- [Image selection](../../../packages/agent-loop/src/request-attachments.ts)
