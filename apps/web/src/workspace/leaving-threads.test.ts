import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { idleArchiveChange } from './components/ThreadArchive.ts'
import { leavingThreads } from './leaving-threads.ts'

test('lists the threads whose deletion or archive was requested', () => {
  const change = { sequence: 1, sending: true, overlay: true }

  expect(
    leavingThreads({
      threadChanges: [
        { ...change, id: ThreadId.make('deleted'), edit: { _tag: 'Delete' } },
        { ...change, id: ThreadId.make('pinned'), edit: { _tag: 'Pin' } },
      ],
      archives: {
        archived: { ...idleArchiveChange, target: 'Archived' },
        restored: { ...idleArchiveChange, target: 'Active' },
        failed: idleArchiveChange,
      },
    }),
  ).toEqual([ThreadId.make('deleted'), ThreadId.make('archived')])
})
