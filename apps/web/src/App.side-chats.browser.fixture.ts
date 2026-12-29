import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultPreferences } from './settings/preferences.ts'
import {
  answered,
  otherId,
  otherThread,
  parentId,
  parentRun,
  parentThread,
  sideChatServer,
} from './side-chats.test-utils.ts'

const audit = Array.from({ length: 60 }, (_, line) => `Paragraph ${line} about rounding.`)

const parent: ThreadDetail = {
  ...parentThread,
  sequence: 4,
  runUsage: { inputTokens: 400, outputTokens: 70, cacheReadTokens: 300, cacheWriteTokens: 20 },
  timeline: [
    ...parentThread.timeline,
    { _tag: 'Message', sequence: 3, role: 'User', text: 'List every case.', sentAt: null },
    {
      _tag: 'Message',
      sequence: 4,
      role: 'Assistant',
      text: audit.join('\n\n'),
      sentAt: null,
    },
  ],
}

const asking =
  (id: ThreadId, run: RunId) =>
  (thread: ThreadDetail): ThreadDetail => ({
    ...thread,
    status: 'Waiting',
    runId: run,
    pendingQuestion: {
      runId: run,
      toolCallId: ToolCallId.make(`layout-${id}`),
      questions: [
        {
          question: 'Which layout?',
          field: 'SingleChoice',
          options: [
            { label: 'Table', preview: '<p>Table</p>' },
            { label: 'Cards', preview: '<p>Cards</p>' },
          ],
        },
      ],
    },
  })

const stopped = ({ runId: _run, ...thread }: ThreadDetail): ThreadDetail => ({
  ...thread,
  status: 'Failed',
  stopSequence: thread.sequence,
})

const side = {
  ...parentThread,
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' as const },
  sequence: 40,
  timeline: Array.from({ length: 40 }, (_, line) => ({
    _tag: 'Message' as const,
    sequence: line + 1,
    role: line % 2 === 0 ? ('User' as const) : ('Assistant' as const),
    text: `Side message ${line}.`,
    sentAt: null,
  })),
}

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

Effect.gen(function* () {
  const { app, edit, received } = yield* sideChatServer([parent, side, otherThread])

  yield* BrowserHost.mountEffect(
    app(),
    {
      selected: parentId,
      initialPreferences: { ...defaultPreferences, escapeStopsRun: true },
    },
    root,
  )

  document.addEventListener('list-requests', () => {
    root.dataset.requests = received
      .map((entry) => `${entry._tag} ${'id' in entry ? entry.id : ''}`)
      .join(', ')
  })

  const edits = {
    'stream-parent': edit(parentId, (thread) => ({ ...thread, streaming: 'Still auditing' })),
    'ask-parent': edit(parentId, asking(parentId, parentRun)),
    'ask-other': edit(otherId, asking(otherId, RunId.make('run-other'))),
    'stop-parent': edit(parentId, stopped),
    'finish-parent': edit(parentId, (thread) => answered(thread, 'All cases listed.')),
  }

  for (const [name, change] of Object.entries(edits)) {
    document.addEventListener(name, () => {
      Effect.runFork(change)
    })
  }

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
