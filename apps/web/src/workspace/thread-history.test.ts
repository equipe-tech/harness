import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { threadEntry, threadHistoryChange } from './thread-history.ts'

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

test('commits a provisional advance only while its destination still owns the URL', () => {
  const before = 'https://harness.test/?thread=before'
  const after = 'https://harness.test/?thread=after'
  const id = ThreadId.make('after')
  const commitFrom = ThreadId.make('before')

  expect(threadHistoryChange(before, { id, replace: true })).toEqual({ replace: after, push: null })

  expect(threadHistoryChange(after, { id: commitFrom, replace: true })).toEqual({
    replace: before,
    push: null,
  })

  expect(threadHistoryChange(after, { id, commitFrom })).toEqual({ replace: before, push: after })
  expect(threadHistoryChange(before, { id, commitFrom })).toEqual({ replace: null, push: null })
})
