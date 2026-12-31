import { ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { AttachmentId } from '@harness/contracts/input-attachment'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { appServices } from './app-mount.test-utils.ts'
import { threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import {
  live,
  unavailable,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'

const thread: ThreadDetail = {
  ...threadDetail(threadSummary({ id: ThreadId.make('drop-thread'), title: 'Drop target' })),
  imageInput: true,
}

const requests = workspaceRequests(
  'GetNewChat',
  'GetProviderUsage',
  'MarkThreadRead',
  'UploadAttachment',
)

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetNewChat: unavailable,
      GetProviderUsage: () => Effect.succeed({ accounts: [] }),
      MarkThreadRead: () => Effect.void,
      UploadAttachment: ({ name, bytes }) =>
        Effect.callback<InputAttachment>((resume) => {
          document.addEventListener(
            'finish-upload',
            () =>
              resume(
                Effect.succeed({
                  id: AttachmentId.make((name === 'first.png' ? 'a' : 'b').repeat(64)),
                  name,
                  mediaType: 'image/png',
                  size: bytes.length,
                  sha256: 'c'.repeat(64),
                }),
              ),
            { once: true },
          )

          document.dispatchEvent(new CustomEvent('upload', { detail: name }))
        }),
    }),
  ),
)

const home = document.body.hasAttribute('data-home')

const protocol = workspaceProtocol(live({ threads: home ? [] : [thread], preview: false }), () =>
  live(thread),
)

Effect.gen(function* () {
  const initialBackground = document.body.hasAttribute('data-wallpaper')
    ? new Blob(['wallpaper'])
    : null

  yield* BrowserHost.mountEffect(
    App,
    {
      selected: home ? null : thread.id,
      initialBackground,
      initialPreferences:
        initialBackground && !home
          ? { ...defaultPreferences, theme: 'System' }
          : defaultPreferences,
    },
    document.body,
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.provide(appServices(client, protocol)), Effect.runFork)
