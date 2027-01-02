import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { idleArchiveChange } from './components/ThreadArchive.ts'
import { memberLabel, roomMemberRows, roomMembers, roomWaitText } from './room-members.ts'
import { waitText } from './thread-summary.ts'

const room = { project: '/project', group: 'group' }

const thread = (name: string, fields: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: ThreadId.make(name),
  title: name,
  project: room.project,
  projectName: 'Project',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  ...fields,
})

const member = (name: string, fields: Partial<ThreadSummary> = {}) =>
  thread(name, { group: { id: room.group, name: 'Group' }, ...fields })

const completed = member('completed', { lifecycle: { state: 'Completed', revision: '1', at: 1 } })

test('only a sole wait for this room replaces working in the count and only the room shortens it', () => {
  const one = member('first', { status: 'Running', waitingFor: ['Room: Group'], listening: true })

  const both = member('second', {
    status: 'Running',
    waitingFor: ['tests', 'Room: Group'],
    listening: true,
  })

  const unrelated = member('third', { status: 'Running', waitingFor: ['Room: Other'] })

  expect(roomMemberRows([one, both, unrelated, completed]).glance).toBe(
    '2 working · 1 listening · 1 done',
  )

  expect(roomWaitText(one)).toBe('Listening')
  expect(roomWaitText(both)).toBe('Listening · Waiting for tests')
  expect(roomWaitText(unrelated)).toBe('Waiting for Room: Other')
  expect(waitText(one)).toBe('Waiting for Room: Group')
})

test('a check named after the room is work, not listening', () => {
  const check = member('check', { status: 'Running', waitingFor: ['Room: Group'] })

  expect(roomMemberRows([check]).glance).toBe('1 working')
  expect(roomMemberRows([check]).counts).toBe('1 waiting')
  expect(roomWaitText(check)).toBe('Waiting for Room: Group')
})

test('a member parked on the Board counts as waiting and names its task', () => {
  const parked = member('parked', { status: 'Running', boardWait: 'to start Fix the import' })
  const working = member('working', { status: 'Running' })

  expect(roomMemberRows([parked, working]).counts).toBe('1 working · 1 waiting')
  expect(roomWaitText(parked)).toBe('Waiting to start Fix the import')
})

test('lists inactive coordinators and placed starts, not children, outsiders or archived threads', () => {
  const coordinator = completed.id

  const threads = [
    completed,
    member('snoozed', { lifecycle: { state: 'Snoozed', revision: '2', at: 2 } }),
    member('paused', { status: 'Failed' }),
    member('placed', { starting: true, status: 'Running' }),
    thread('unplaced', { starting: true, status: 'Running' }),
    member('worker', { coordinator }),
    thread('side', { coordinator, sideChat: { access: 'ReadOnly' } }),
    thread('converted'),
    member('archived', { archivedAt: 1 }),
    member('other project', { project: '/another' }),
    member('other group', { group: { id: 'other', name: 'Other' } }),
  ]

  expect(roomMembers(threads, room, {}).map(({ title }) => title)).toEqual([
    'completed',
    'snoozed',
    'paused',
    'placed',
  ])

  const changes = {
    completed: { ...idleArchiveChange, target: 'Archived' },
    archived: { ...idleArchiveChange, target: 'Active' },
  } satisfies Parameters<typeof roomMembers>[2]

  expect(roomMembers(threads, room, changes).map(({ title }) => title)).toEqual([
    'snoozed',
    'paused',
    'placed',
    'archived',
  ])
})

test('keeps finished results done after reading and separates unseen failures and questions from members', () => {
  const finished = member('unread', { status: 'Done', alert: { kind: 'Done', sequence: 1 } })
  const read = member('read', { alert: finished.alert ?? null, position: 5 })

  const rows = roomMemberRows([
    member('idle'),
    member('seen', { status: 'Failed', unseenFailure: false }),
    member('question', { status: 'Waiting', alert: { kind: 'Waiting', sequence: 2, count: 1 } }),
    member('working', { status: 'Running', waitingFor: ['tests'] }),
    completed,
    finished,
    member('unseen', { status: 'Failed', position: 2 }),
    read,
    member('starting', { starting: true, position: 4 }),
  ])

  expect(rows.needs.map(({ title }) => title)).toEqual(['unseen', 'question'])
  expect(rows.first).toEqual({ thread: ThreadId.make('question'), sequence: 2 })

  expect(rows.members.map(({ thread, status }) => [thread.title, status])).toEqual([
    ['starting', 'Running'],
    ['working', 'Running'],
    ['read', 'Done'],
    ['completed', 'Done'],
    ['unread', 'Done'],
    ['seen', 'Failed'],
    ['idle', 'Idle'],
  ])

  expect(rows.glance).toBe('2 need you · 2 working · 3 done · 1 failed · 1 idle')
  expect(roomMemberRows([finished, read]).glance).toBe('All 2 done')
})

test('a member paused at the team limit never reads as failed, before or after the user saw it', () => {
  const alert = {
    kind: 'Failed',
    sequence: 1,
    reason: 'UsageLimitReached',
    paused: true,
    teamLimit: { percent: 80, account: 'work', window: 300, resetsAt: 9000 },
  } as const

  const paused = member('paused', { status: 'Failed', alert })

  expect(memberLabel(paused, 'Failed')).toBe('Paused')
  expect(roomMemberRows([{ ...paused, unseenFailure: false }]).glance).toBe('1 paused')
})
