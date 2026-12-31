import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { Effect } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { BrowserHost } from 'effect/ui/html'

import { WorkBlock } from './WorkBlock.ts'

const container = document.createElement('main')
const update = document.createElement('button')

update.id = 'close-work'

document.body.append(container, update)

const props = {
  thread: ThreadId.make('focus'),
  active: true,
  worker: false,
  display: 'Recent',
  work: {
    _tag: 'Work',
    sequence: 1,
    open: true,
    startedAt: 1000,
    finishedAt: null,
    images: [
      {
        id: AttachmentId.make('a'.repeat(64)),
        name: 'screen.png',
        mediaType: 'image/png',
        size: 4,
        sha256: 'a'.repeat(64),
        sequence: 1,
      },
    ],
    steps: document.body.hasAttribute('data-single')
      ? [
          {
            _tag: 'Tool',
            sequence: 1,
            kind: 'Read',
            name: 'read',
            target: 'src/index.ts',
            status: 'Completed',
            startedAt: 1000,
            finishedAt: 1500,
          } as const,
        ]
      : Array.from({ length: 7 }, (_, sequence) => ({ _tag: 'Compaction' as const, sequence })),
  },
} as const

Effect.gen(function* () {
  const root = yield* BrowserHost.mountEffect(WorkBlock, props, container)

  update.addEventListener('click', () =>
    root.setProps({ ...props, work: { ...props.work, open: false, finishedAt: 2000 } }),
  )

  yield* Effect.never
}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runFork)
