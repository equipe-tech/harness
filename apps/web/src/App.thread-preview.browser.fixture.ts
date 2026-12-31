import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultPreferences } from './settings/preferences.ts'
import { answered, parentId, parentThread, sideChatServer } from './side-chats.test-utils.ts'

const parent = answered(parentThread, 'All cases listed.')

const open: ThreadDetail = {
  ...parent,
  runUsage: { inputTokens: 400, outputTokens: 70, cacheReadTokens: 300, cacheWriteTokens: 20 },
}

const tasks = Array.from({ length: 40 }, (_, index): ThreadDetail => ({
  ...parent,
  id: ThreadId.make('task-' + index),
  title: 'Task ' + index,
  lifecycleSequence: parent.sequence,
  branch: 'preview-topic',
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Ask ' + index + '.', sentAt: null },
  ],
}))

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

Effect.gen(function* () {
  const { app } = yield* sideChatServer([open, ...tasks])

  yield* BrowserHost.mountEffect(
    app(),
    { selected: parentId, initialPreferences: defaultPreferences },
    root,
  )

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
