import { ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcGroup } from 'effect/rpc'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol } from './workspace-rpc.test-utils.ts'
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

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'GetThread' ||
      rpc._tag === 'GetProviderUsage' ||
      rpc._tag === 'MarkThreadRead' ||
      rpc._tag === 'UploadAttachment',
  ),
)

const client = workspaceHttp(requests).pipe(
  Layer.provide(
    requests.toLayer({
      GetThread: () => Effect.succeed(thread),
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
const protocol = workspaceProtocol(live({ threads: [thread], preview: false }), () => live(thread))

Effect.gen(function* () {
  yield* BrowserHost.mountEffect(App, { selected: thread.id }, document.body)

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
