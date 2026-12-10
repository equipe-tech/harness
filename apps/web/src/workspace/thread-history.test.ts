import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { threadEntry } from './thread-history.ts'

test('adds a history entry only for a thread that the URL does not name', () => {
  const id = ThreadId.make('thread-next')

  expect([
    threadEntry('https://harness.test/?thread=thread-next&view=1', id),
    threadEntry('https://harness.test/?thread=thread-last&view=1', id),
    threadEntry('https://harness.test/', id),
  ]).toEqual([
    null,
    'https://harness.test/?thread=thread-next&view=1',
    'https://harness.test/?thread=thread-next',
  ])
})
