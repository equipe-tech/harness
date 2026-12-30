import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { endedRooms } from './ended-rooms.ts'

const project = '/service'
const api = { id: 'api', name: 'API' }
const web = { id: 'web', name: 'Web' }

const member = (id: string, group = api, extra: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: ThreadId.make(id),
  title: id,
  project,
  projectName: 'Service',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  group,
  ...extra,
})

const a = member('a')
const b = member('b', web)

const rooms = [
  { project, group: 'api' },
  { project, group: 'web' },
]

test('asks only for rooms a selection empties, counting archived coordinators but not starts or children', () => {
  const c = member('c', { id: 'other', name: 'Other' })

  const threads = [
    a,
    b,
    c,
    member('child', api, { coordinator: a.id }),
    member('start', api, { starting: true }),
    member('foreign', api, { project: '/other' }),
  ]

  const edit = {
    project,
    action: 'create',
    threads: [a.id, b.id, c.id],
    name: 'Next',
  } satisfies Parameters<typeof endedRooms>[1]

  const workspace = { rooms, threads, preview: false }

  expect(endedRooms(workspace, edit)).toEqual([
    { group: 'api', name: 'API', room: null, posts: null },
    { group: 'web', name: 'Web', room: null, posts: null },
  ])

  expect(endedRooms({ ...workspace, rooms: [] }, edit)).toEqual([])
  expect(endedRooms({ preview: false, threads }, edit)).toEqual([])

  const remove = { project, action: 'remove', threads: [a.id] } satisfies Parameters<
    typeof endedRooms
  >[1]

  expect(endedRooms({ ...workspace, threads: [...threads, member('left')] }, remove)).toEqual([])

  expect(
    endedRooms(
      { ...workspace, threads: [...threads, member('old', api, { archivedAt: 1 })] },
      remove,
    ),
  ).toEqual([])

  const place = {
    project,
    anchor: b.id,
    side: 'Below',
    expectedMemberships: [{ thread: a.id, group: 'api' }],
  } satisfies Parameters<typeof endedRooms>[1]

  expect(endedRooms(workspace, place)).toEqual([])
  expect(endedRooms(workspace, { ...place, group: 'api' })).toEqual([])

  expect(endedRooms(workspace, { ...place, group: null })).toEqual([
    { group: 'api', name: 'API', room: null, posts: null },
  ])
})
