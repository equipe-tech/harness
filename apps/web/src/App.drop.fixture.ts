import { ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const thread: ThreadDetail = {
  id: ThreadId.make('drop-thread'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Drop target',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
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
      GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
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

const live = <A>(value: A) => Stream.concat(Stream.succeed(value), Stream.never)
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
}).pipe(
  Effect.scoped,
  Effect.provide([
    client,
    workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
    RememberThread.toLayer(() => Effect.void),
    KeyValueStore.layerMemory,
  ]),
  Effect.runFork,
)
