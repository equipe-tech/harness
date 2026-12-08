import type { ThreadId } from '@harness/contracts/ids'
import { Command } from 'effect/ui'

import { AppMessage } from './app-state.ts'
import type { PickedImage } from './workspace/attachment-draft.ts'
import { UploadImage } from './workspace/components/Composer.ts'

export const uploadImages = (id: ThreadId, uploads: ReadonlyArray<PickedImage>) =>
  uploads.map(({ key, file }) =>
    UploadImage.make({ file }).pipe(
      Command.match({
        onSuccess: (attachment) => AppMessage.UploadedImage({ id, key, attachment }),
        onFailure: ({ reason }) => AppMessage.FailedImage({ id, key, reason }),
      }),
    ),
  )
