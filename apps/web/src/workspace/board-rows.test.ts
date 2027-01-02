import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { boardTask } from './board-page.fixture.ts'
import { finishedList, openSections } from './board-rows.ts'

const by = (_tag: 'Claimed' | 'Suspended' | 'Completed') =>
  ({ _tag, member: ThreadId.make('api') }) as const

test('open tasks follow how soon they need attention and keep the plan order within a section', () => {
  const sections = openSections([
    boardTask('later'),
    boardTask('next', { _tag: 'Open' }, { ready: true }),
    boardTask('stuck', { _tag: 'Blocked', member: ThreadId.make('api'), reason: 'No access' }),
    boardTask('second', by('Claimed')),
    boardTask('calm', by('Suspended'), { stopped: 'ByUser' }),
    boardTask('resumed', by('Suspended')),
    boardTask('lost', by('Claimed'), { stopped: 'Unexpected' }),
  ])

  expect(sections.map(({ label, rows }) => [label, ...rows.map(({ title }) => title)])).toEqual([
    ['Stopped', 'lost'],
    ['Blocked', 'stuck'],
    ['In progress', 'second', 'resumed'],
    ['Stopped by you', 'calm'],
    ['Ready', 'next'],
    ['Waiting for other tasks', 'later'],
  ])
})

const done = (...names: ReadonlyArray<string>) =>
  names.map((name) => boardTask(name, by('Completed')))

const shown = (...[live, older]: Parameters<typeof finishedList>) => {
  const { tasks, before } = finishedList(live, older)

  return [tasks.map(({ title }) => title).join(''), before]
}

test('newly finished tasks join the older ones already loaded without a gap or a repeat', () => {
  const older = { tasks: done('d', 'c', 'b', 'a'), before: 1 }

  expect(shown({ tasks: done('d', 'c'), before: 3 }, null)).toEqual(['dc', 3])
  expect(shown({ tasks: done('e', 'd'), before: 4 }, older)).toEqual(['edcba', 1])

  expect(shown({ tasks: done('e', 'd'), before: 4 }, { tasks: older.tasks })).toEqual([
    'edcba',
    undefined,
  ])

  expect(shown({ tasks: done('g', 'f'), before: 6 }, older)).toEqual(['gf', 6])
})
