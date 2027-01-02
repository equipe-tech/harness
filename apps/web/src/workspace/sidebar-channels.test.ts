import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { releaseBoard } from './board-page.fixture.ts'
import { idleArchiveChange } from './components/ThreadArchive.ts'
import { channelHomes, channelNeed, unlistedChannels, unlistedReason } from './sidebar-channels.ts'
import { projectGroups, sidebarLists } from './sidebar-order.ts'

const completed = { state: 'Completed', at: 1, revision: 'a' } as const

const thread = (id: string, project: string, group: string): ThreadSummary => ({
  id: ThreadId.make(id),
  title: id,
  project,
  projectName: `Project ${project}`,
  group: { id: group, name: `Group ${group}`, icon: 'bolt' },
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const resting = (id: string, project: string, group: string) => ({
  ...thread(id, project, group),
  lifecycle: completed,
})

const channel = (project: string, group: string) => ({ project, group, board: releaseBoard })

const marked = (project: string, group: string, id?: string) => ({
  project,
  group,
  board: {
    ...releaseBoard,
    attention: [{ reason: 'Stopped' as const, ...(id && { thread: ThreadId.make(id) }) }],
  },
})

const sections = (
  threads: ReadonlyArray<ThreadSummary>,
  rooms: Parameters<typeof channelHomes>[1],
  collapsed: ReadonlyArray<string> = [],
) => {
  const lists = sidebarLists({ threads, preview: false }, {})

  return projectGroups(lists.live, false, collapsed, null, channelHomes(lists, rooms)).map(
    ({ name, group, count }) => [name, group?.icon, count],
  )
}

test('a resting group keeps one section only when it has a Board', () => {
  const threads = [
    thread('live', 'b', 'two'),
    resting('first', 'b', 'one'),
    resting('second', 'b', 'one'),
    resting('mixed', 'b', 'two'),
    resting('plain', 'b', 'three'),
    resting('alone', 'a', 'one'),
  ]

  const rooms = [
    channel('b', 'one'),
    channel('b', 'two'),
    { project: 'b', group: 'three' },
    channel('a', 'one'),
    channel('b', 'unknown'),
  ]

  expect(sections(threads, rooms)).toEqual([
    ['Project a', undefined, 0],
    ['Group one', 'bolt', 0],
    ['Project b', undefined, 1],
    ['Group one', 'bolt', 0],
    ['Group two', 'bolt', 1],
  ])

  expect(sections(threads, rooms, ['b'])).toEqual([
    ['Project a', undefined, 0],
    ['Group one', 'bolt', 0],
    ['Project b', undefined, 1],
  ])

  expect(sections(threads, [{ project: 'b', group: 'one' }])).toEqual([
    ['Project b', undefined, 1],
    ['Group two', 'bolt', 1],
  ])
})

test('an archive in progress takes the channel away with its last member', () => {
  const only = resting('only', 'a', 'one')
  const workspace = { threads: [only], preview: false }

  const archived = sidebarLists(workspace, {
    only: { ...idleArchiveChange, target: 'Archived', sending: true },
  })

  expect(channelHomes(sidebarLists(workspace, {}), [channel('a', 'one')])).toEqual([only])
  expect(channelHomes(archived, [channel('a', 'one')])).toEqual([])
})

test('the channel keeps the most urgent reason that no listed thread shows', () => {
  const api = resting('api', 'a', 'one')
  const lists = sidebarLists({ threads: [api], preview: false }, {})
  const stopped = { thread: api.id, reason: 'Stopped' as const }
  const attention = [stopped, { reason: 'Reviewer' as const }]

  expect(unlistedReason({ ...releaseBoard, attention }, new Set([api.id]))).toBe('Reviewer')

  expect(
    unlistedReason({ ...releaseBoard, attention: [stopped] }, new Set([api.id])),
  ).toBeUndefined()

  expect(unlistedReason({ ...releaseBoard, attention: [stopped] }, new Set())).toBe('Stopped')

  expect(channelNeed({ ...releaseBoard, attention }, lists)).toEqual({
    reason: 'Reviewer',
    thread: undefined,
  })

  expect(channelNeed({ ...releaseBoard, attention: [stopped] }, lists)?.thread).toBe(api)
})

test('each marked channel is listed once by name, and only while its group has a thread', () => {
  const threads = [
    thread('web', 'b', 'two'),
    resting('api', 'b', 'two'),
    resting('only', 'a', 'one'),
    thread('calm', 'a', 'calm'),
    thread('listed', 'a', 'listed'),
    { ...thread('gone', 'a', 'gone'), archivedAt: 1 },
  ]

  const rooms = [
    marked('b', 'two', 'api'),
    marked('a', 'one'),
    marked('a', 'listed', 'listed'),
    marked('a', 'gone'),
    channel('a', 'calm'),
    { project: 'a', group: 'plain' },
  ]

  const lists = sidebarLists({ threads, preview: false }, {})
  const live = new Set(lists.live.map(({ id }) => id))

  expect(unlistedChannels(lists, rooms, live)).toEqual([
    { target: { project: 'a', group: 'one' }, name: 'Group one', projectName: 'Project a' },
    { target: { project: 'b', group: 'two' }, name: 'Group two', projectName: 'Project b' },
  ])

  expect(unlistedChannels(lists, undefined, live)).toEqual([])
})
