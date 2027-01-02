import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, TimelineEntry } from '@harness/contracts/workspace-rpc'

import { threadDetail } from '../app-scene.test-utils.ts'
import { conversationPages } from './conversation-pages.ts'
import { withRunChanges } from './run-changes.ts'

const user = (sequence: number) =>
  ({ _tag: 'Message', sequence, role: 'User', text: 'Go.', sentAt: 1000 }) as const

const answer = (sequence: number) =>
  ({
    _tag: 'Message',
    sequence,
    role: 'Assistant',
    text: 'Done.',
    sentAt: null,
    final: true,
  }) as const

const change = (sequence: number) => ({
  runId: RunId.make(`run-${sequence}`),
  sequence,
  files: 1,
  additions: 1,
  deletions: 0,
})

const thread = (timeline: ReadonlyArray<TimelineEntry>): ThreadDetail => ({
  ...threadDetail({
    id: ThreadId.make('alpha'),
    project: '/work/app',
    projectName: 'app',
    title: 'Edit a file',
    provider: 'Codex',
    status: 'Done',
    lastActivityAt: null,
  }),
  timeline,
})

const rows = (timeline: ReadonlyArray<TimelineEntry>, ends: ReadonlyArray<number>) => {
  const pages = withRunChanges(conversationPages(thread(timeline), 'Full'), ends.map(change))

  return [...pages.history.items, ...pages.latest.items].flatMap((page) =>
    page.rows.map(({ _tag, sequence }) => `${_tag} ${sequence}`),
  )
}

test('the changes of each run follow its last entry', () => {
  expect(rows([user(1), answer(5), user(8), answer(12)], [6, 13])).toEqual([
    'Message 1',
    'Message 5',
    'RunChanges 6',
    'Message 8',
    'Message 12',
    'RunChanges 13',
  ])
})

test('a message sent while the run worked stays below the changes of that run', () => {
  expect(rows([user(1), answer(5), user(6), answer(12)], [7])).toEqual([
    'Message 1',
    'Message 5',
    'RunChanges 7',
    'Message 6',
    'Message 12',
  ])
})
