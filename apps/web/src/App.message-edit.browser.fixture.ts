import { InputId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultPreferences } from './settings/preferences.ts'
import { otherThread, parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'

const { runId: _run, ...settledParent } = parentThread

const parent: ThreadDetail = {
  ...settledParent,
  status: 'Idle',
  sequence: 4,
  timeline: [
    {
      _tag: 'Message',
      sequence: 1,
      role: 'User',
      inputId: InputId.make('first'),
      text: 'Audit @src/money.ts and list every rounding rule.',
      mentions: [{ start: 6, end: 19, target: { _tag: 'File', path: 'src/money.ts' } }],
      sentAt: 1_767_225_600_000,
    },
    {
      _tag: 'Message',
      sequence: 2,
      role: 'Assistant',
      text: 'Totals round half to even. Line items keep four decimals until the invoice closes.',
      sentAt: 1_767_225_660_000,
      final: true,
      forkable: true,
    },
    {
      _tag: 'Message',
      sequence: 3,
      role: 'User',
      inputId: InputId.make('second'),
      text: 'Change the tax to round up.',
      sentAt: 1_767_225_720_000,
    },
    {
      _tag: 'Message',
      sequence: 4,
      role: 'Assistant',
      text: 'The tax now rounds up, and the invoice tests pass.',
      sentAt: 1_767_225_780_000,
      final: true,
      forkable: true,
    },
  ],
}

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

Effect.gen(function* () {
  const { app } = yield* sideChatServer([parent, otherThread])

  yield* BrowserHost.mountEffect(
    app(),
    { selected: parentId, initialPreferences: defaultPreferences },
    root,
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
