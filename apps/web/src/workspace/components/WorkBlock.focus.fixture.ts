import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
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
    steps: Array.from({ length: 7 }, (_, sequence) => ({ _tag: 'Compaction' as const, sequence })),
  },
} as const

Effect.gen(function* () {
  const root = yield* BrowserHost.mountEffect(WorkBlock, props, container)

  update.addEventListener('click', () =>
    root.setProps({ ...props, work: { ...props.work, open: false, finishedAt: 2000 } }),
  )

  yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
