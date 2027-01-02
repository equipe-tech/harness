import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultPreferences } from './settings/preferences.ts'
import {
  otherId,
  otherThread,
  parentId,
  parentThread,
  sideChatServer,
} from './side-chats.test-utils.ts'

const cited =
  'Totals round **half to even**, as the ledger expects.\n\n```ts\nconst total = round(sum)\nconst tax = round(total * rate)\n```\n\n| Case | Result |\n| --- | --- |\n| 2.5 | 2 |\n| 3.5 | 4 |\n\nThe rate is $r = 0.2$ here.'

const quote = {
  thread: parentId,
  reply: 204,
  text: 'half to even',
  start: 13,
  end: 25,
  prefix: 'Totals round ',
  suffix: ', as the ledger expects. const t',
}

const user = (sequence: number, text: string) => ({
  _tag: 'Message' as const,
  sequence,
  role: 'User' as const,
  text,
  sentAt: null,
})

const reply = (sequence: number, text: string) => ({
  ...user(sequence, text),
  role: 'Assistant' as const,
  final: true as const,
})

const turnCount = 200

const last = turnCount * 2 + 3

const turns = Array.from({ length: turnCount }, (_, index) => [
  user(index * 2 + 3, `Question ${index}`),
  reply(
    index * 2 + 4,
    index === 100 ? cited : `Answer ${index}. The quick brown fox keeps the total exact.`,
  ),
]).flat()

const sent = 'why not up? and half to even gone'

const { runId: _run, ...settled } = parentThread

const parent: ThreadDetail = {
  ...settled,
  status: 'Idle',
  sequence: last + 1,
  timeline: [
    user(1, 'Audit the rounding.'),
    reply(2, 'Starting the audit.'),
    ...turns,
    {
      ...user(last, sent),
      mentions: [
        {
          start: 0,
          end: 11,
          target: { _tag: 'Citation', citation: { ...quote, comment: 'why not up?' } },
        },
        {
          start: 16,
          end: 28,
          target: { _tag: 'Citation', citation: { ...quote, reply: 9999 } },
        },
      ],
    },
    reply(last + 1, 'Half to even avoids a bias. The quick brown fox keeps the total exact.'),
  ],
}

const side: ThreadDetail = {
  ...settled,
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  status: 'Idle',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' },
  sequence: 2,
  timeline: [
    {
      ...user(1, 'half to even'),
      mentions: [{ start: 0, end: 12, target: { _tag: 'Citation', citation: quote } }],
    },
    reply(2, 'It removes the upward drift of repeated rounding.'),
  ],
}

const importQuote = { thread: otherId, prefix: '', suffix: '' }

const imported: ThreadDetail = {
  ...otherThread,
  sequence: 5,
  timeline: [
    user(1, 'Import the customers.'),
    { ...user(2, 'The draft import skips empty rows.'), role: 'Assistant' },
    reply(3, 'Imported 40 customers.'),
    {
      ...user(4, 'skips empty rows and Imported 90 customers'),
      mentions: [
        {
          start: 0,
          end: 16,
          target: {
            _tag: 'Citation',
            citation: { ...importQuote, reply: 2, text: 'skips empty rows', start: 17, end: 33 },
          },
        },
        {
          start: 21,
          end: 42,
          target: {
            _tag: 'Citation',
            citation: {
              ...importQuote,
              reply: 3,
              text: 'Imported 90 customers',
              start: 0,
              end: 21,
            },
          },
        },
      ],
    },
    reply(5, 'Both rows are ready.'),
  ],
}

const opening = 'The draft import skips empty rows.'

const replied: ThreadDetail = {
  ...otherThread,
  id: ThreadId.make('replied'),
  title: 'Keep the empty rows',
  sequence: 5,
  timeline: [
    user(1, 'Import the customers.'),
    { ...user(2, opening), role: 'Assistant' },
    reply(3, 'Imported 40 customers.'),
    {
      ...user(4, `${opening} Keep them.`),
      mentions: [
        {
          start: 0,
          end: opening.length,
          target: {
            _tag: 'Reply',
            response: {
              ...importQuote,
              thread: ThreadId.make('replied'),
              reply: 2,
              text: opening,
              start: 0,
              end: opening.length,
            },
          },
        },
      ],
    },
    reply(5, 'The empty rows stay.'),
  ],
}

let refusing = false

document.addEventListener('refuse', () => {
  refusing = true
})

document.addEventListener('accept', () => {
  refusing = false
})

const root = document.createElement('div')

root.id = 'app'

document.body.append(root)

Effect.gen(function* () {
  const { app, received } = yield* sideChatServer([parent, side, imported, replied], {
    submits: Effect.suspend(() =>
      refusing ? Effect.fail(new WorkspaceError({ reason: 'Unavailable' })) : Effect.void,
    ),
    starts: () =>
      Effect.suspend(() =>
        refusing
          ? Effect.die('Expected a path\n  at ["mentions"][0]["target"]')
          : Effect.succeed('Reply' as const),
      ),
  })

  yield* BrowserHost.mountEffect(
    app(),
    { selected: parentId, initialPreferences: { ...defaultPreferences } },
    root,
  )

  document.addEventListener('list-requests', () => {
    root.dataset.requests = JSON.stringify(received)
  })

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runFork)
