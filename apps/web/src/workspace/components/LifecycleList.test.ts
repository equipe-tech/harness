import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { lifecycleSections } from './LifecycleList.ts'

const completed = (id: string, minute: number, reason: 'Manual' | 'Merged'): ThreadSummary => ({
  id: ThreadId.make(id),
  title: id,
  project: '/work',
  projectName: 'Work',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  lifecycle: {
    state: 'Completed',
    revision: id,
    at: new Date(2035, 3, 3, 12, minute).getTime(),
    reason,
  },
})

const early = completed('early', 1, 'Manual')
const merged = completed('merged', 2, 'Merged')
const late = completed('late', 3, 'Manual')
const later = completed('later', 4, 'Manual')

const sections = (...threads: Parameters<typeof lifecycleSections>[0]) =>
  lifecycleSections(threads).map(({ key, threads }) => [key, threads.map(({ id }) => String(id))])

test('a thread completed at the front joins its section without renaming that or an older section', () => {
  expect(sections(late, merged, early)).toEqual([
    ['Completed:Tue Apr 03 2035:Manual:1', ['late']],
    ['Completed:Tue Apr 03 2035:Merged:0', ['merged']],
    ['Completed:Tue Apr 03 2035:Manual:0', ['early']],
  ])

  expect(sections(later, late, merged, early)).toEqual([
    ['Completed:Tue Apr 03 2035:Manual:1', ['later', 'late']],
    ['Completed:Tue Apr 03 2035:Merged:0', ['merged']],
    ['Completed:Tue Apr 03 2035:Manual:0', ['early']],
  ])
})
