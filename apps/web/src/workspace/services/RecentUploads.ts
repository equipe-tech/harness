import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentContent, AttachmentId } from '@harness/contracts/input-attachment'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Cache, Context, Effect, Equal, Layer, Option } from 'effect'

type Upload = typeof AttachmentContent.Type

const make = Effect.gen(function* () {
  const uploads = yield* Cache.make<AttachmentId, Upload | undefined>({
    capacity: attachmentCountLimit,
    timeToLive: '5 minutes',
    lookup: () => Effect.succeed(undefined),
  })

  const take = Effect.fnUntraced(function* (thread: ThreadDetail, id: AttachmentId) {
    const upload = Option.getOrUndefined(yield* Cache.getSuccess(uploads, id))

    if (upload === undefined) {
      return
    }

    const sent = thread.timeline.findLast(
      (entry) =>
        entry._tag === 'Message' &&
        entry.role === 'User' &&
        entry.attachments?.some((attachment) => Equal.equals(attachment, upload.attachment)),
    )

    if (sent === undefined) {
      return
    }

    yield* Cache.invalidate(uploads, id)

    return upload
  })

  return {
    remember: (upload: Upload) => Cache.set(uploads, upload.attachment.id, upload),
    take,
  }
})

export class RecentUploads extends Context.Service<RecentUploads, Effect.Success<typeof make>>()(
  'workspace/RecentUploads',
) {
  static readonly layer = Layer.effect(RecentUploads, make)
}
