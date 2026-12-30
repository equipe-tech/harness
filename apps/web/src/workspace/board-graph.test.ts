import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadBoard } from '@harness/contracts/thread-board'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { boardGraph } from './board-graph.ts'
import { boardLanes, lanesNeedingUser } from './board-lanes.ts'

const id = ThreadId.make('coordinator')

const worker = (name: string, status: ThreadSummary['status']): ThreadSummary => ({
  id: ThreadId.make(name),
  coordinator: id,
  project: '/work/shop',
  projectName: 'Shop',
  title: `Task of ${name}`,
  provider: 'Codex',
  status,
  lastActivityAt: 10,
})

const planned = (lanes: NonNullable<ThreadBoard['plan']>['lanes']): ThreadBoard => ({
  id,
  plan: { title: 'Rounding', lanes },
  workers: [],
})

const states = (lanes: ReturnType<typeof boardLanes>) =>
  lanes.map(({ title, state }) => [title, state])

test('a worker sets the state of the lane it names, and work outside the plan stays visible', () => {
  const lanes = boardLanes(
    planned([{ title: 'Read code', state: 'done' }, { title: 'Fix API' }, { title: 'Release' }]),
    [worker('api', 'Waiting'), worker('extra', 'Running'), worker('named', 'Failed')],
    [
      { id: ThreadId.make('api'), name: 'worker', lane: ' fix api ' },
      { id: ThreadId.make('named'), name: 'worker', lane: 'Write docs' },
    ],
  )

  expect(states(lanes)).toEqual([
    ['Read code', 'Done'],
    ['Fix API', 'Asks'],
    ['Release', 'Planned'],
    ['Task of extra', 'Working'],
    ['Write docs', 'Failed'],
  ])
})

test('a second attempt takes over its lane, and two active workers of one lane both stay visible', () => {
  const board = planned([{ title: 'Fix API' }])

  const profiles = ['first', 'second'].map((name) => ({
    id: ThreadId.make(name),
    name: 'worker',
    lane: 'Fix API',
  }))

  const retried = boardLanes(
    board,
    [worker('first', 'Failed'), worker('second', 'Running')],
    profiles,
  )

  const parallel = boardLanes(
    board,
    [worker('first', 'Running'), worker('second', 'Running')],
    profiles,
  )

  expect(retried.map((lane) => lane.worker?.id)).toEqual([ThreadId.make('second')])

  expect(parallel.map((lane) => lane.worker?.id)).toEqual([
    ThreadId.make('first'),
    ThreadId.make('second'),
  ])
})

const activity = (name: string, assignedAt: number) => ({
  id: ThreadId.make(name),
  files: 0,
  added: 0,
  removed: 0,
  assignedAt,
})

test('a settled lane belongs to the worker that got its latest task, whatever the worker order', () => {
  const board = planned([{ title: 'Fix API' }])

  const [lane] = boardLanes(
    { ...board, workers: [activity('first', 9), activity('second', 5)] },
    [worker('first', 'Failed'), worker('second', 'Done')],
    ['first', 'second'].map((name) => ({
      id: ThreadId.make(name),
      name: 'worker',
      lane: 'Fix API',
    })),
  )

  expect(lane).toMatchObject({ state: 'Failed', worker: { id: 'first' } })
})

const approval = (state: 'done' | 'working') =>
  boardLanes(
    planned([
      { title: 'Fix', state },
      { title: 'Docs', state: 'working' },
      { title: 'Approve', state: 'needs_user', after: ['Fix'] },
    ]),
    [],
    [],
  )

test('asks for the user only when nothing before that step is open', () => {
  expect(lanesNeedingUser(approval('working'))).toEqual([])
  expect(states(lanesNeedingUser(approval('done')))).toEqual([['Approve', 'NeedsUser']])
})

test('each branch joins the main line at the first planned step that waits for it', () => {
  const { rows } = boardGraph(
    boardLanes(
      planned([
        { title: 'Read', state: 'done' },
        { title: 'API', state: 'working' },
        { title: 'Docs', state: 'working' },
        { title: 'Integrate', after: ['API'] },
        { title: 'Publish', after: ['Integrate', 'Docs'] },
      ]),
      [],
      [],
    ),
    undefined,
    0,
  )

  expect(rows.map((row) => (row._tag === 'Lane' ? row.lane.title : row._tag))).toEqual([
    'Read',
    'Now',
    'API',
    'Docs',
    'Merge',
    'Integrate',
    'Merge',
    'Publish',
  ])

  const joins = rows.flatMap((row) =>
    row._tag === 'Merge' ? [row.curves.map(({ track }) => track)] : [],
  )

  expect(joins).toEqual([[1], [2]])

  expect(rows.find((row) => row.key === 'lane-integrate')?.rails.map(({ track }) => track)).toEqual(
    [0, 2],
  )
})

test('more live work than tracks shares the last track without dropping a lane', () => {
  const names = Array.from({ length: 9 }, (_, index) => `Task ${index + 1}`)

  const { rows, tracks } = boardGraph(
    boardLanes(planned(names.map((title) => ({ title, state: 'working' as const }))), [], []),
    undefined,
    0,
  )

  const shown = rows.flatMap((row) => (row._tag === 'Lane' ? [[row.lane.title, row.track]] : []))

  expect(tracks).toBe(6)
  expect(shown.map(([title]) => title)).toEqual(names)
  expect(shown.map(([, track]) => track)).toEqual([1, 2, 3, 4, 5, 6, 6, 6, 6])
})

test('lanes that share the last track keep every join, and the track goes on to its last one', () => {
  const working = Array.from({ length: 8 }, (_, index) => ({
    title: `Task ${index + 1}`,
    state: 'working' as const,
  }))

  const { rows } = boardGraph(
    boardLanes(
      planned([
        ...working,
        { title: 'Integrate', after: ['Task 1', 'Task 2', 'Task 3', 'Task 4', 'Task 5', 'Task 6'] },
        { title: 'Publish', after: ['Task 7'] },
        { title: 'Announce', after: ['Publish'] },
      ]),
      [],
      [],
    ),
    undefined,
    0,
  )

  const joins = rows.flatMap((row) =>
    row._tag === 'Merge' ? [[row.key, row.curves.map(({ track }) => track)]] : [],
  )

  const trackOf = (key: string) =>
    rows.find((row) => row.key === key)?.rails.map(({ track }) => track)

  expect(joins).toEqual([
    ['merge-lane-integrate', [1, 2, 3, 4, 5, 6]],
    ['merge-lane-publish', [6]],
  ])

  expect(trackOf('lane-integrate')).toEqual([0, 6])
  expect(trackOf('lane-publish')).toEqual([0])
})
