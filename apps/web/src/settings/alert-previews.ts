import { threadAlertPreviewLimit } from '@harness/contracts/workspace-rpc'
import type { ThreadAlertPreviewKey } from '@harness/contracts/workspace-rpc'
import { Effect, Request, RequestResolver } from 'effect'

import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'

interface Preview extends Request.Request<string | null | undefined> {
  readonly _tag: 'Preview'
  readonly key: ThreadAlertPreviewKey
}

const Preview = Request.tagged<Preview>('Preview')

export const previewReader = Effect.map(WorkspaceClient, (client) => {
  const resolver = RequestResolver.fromEffectTagged<Preview>()({
    Preview: (entries) => {
      const keys = entries.map(({ request }) => request.key)

      return client.GetThreadAlertPreviews({ keys }).pipe(
        Effect.timeout('2 seconds'),
        Effect.map((rows) =>
          keys.map(
            ({ id, kind, sequence }) =>
              rows.find((row) => row.id === id && row.kind === kind && row.sequence === sequence)
                ?.text,
          ),
        ),
        Effect.orElseSucceed(() => keys.map(() => null)),
      )
    },
  }).pipe(RequestResolver.batchN(threadAlertPreviewLimit))

  return (key: ThreadAlertPreviewKey) => Effect.request(Preview({ key }), resolver)
})
