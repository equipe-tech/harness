import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId, RoomPostId } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { ChipTarget } from './message-draft.ts'
import { blankRoomDraft, rebaseRoomEdit, roomDraftCheck, roomEdit } from './room-draft.ts'
import { roomPostFailureText } from './room-failure.ts'
import type { RoomDraft } from './room-panel.ts'

const check = (letters: number) =>
  roomDraftCheck({ text: 'a'.repeat(letters) + '\n', mentions: [] }, [])

test('counts the escaped line break at the post boundary without trimming it', () => {
  expect(check(1998)).toMatchObject({ count: 2000, valid: true })
  expect(check(1999)).toMatchObject({ count: 2001, valid: false })
})

const members = Array.from('abcdefghi', (title): ThreadSummary => ({
  id: ThreadId.make(title),
  title,
  provider: 'Codex',
  project: '/work',
  projectName: 'Work',
  status: 'Idle',
  lastActivityAt: null,
}))

const addressed = (ids: string) => ({
  text: Array.from(ids, (name) => '@' + name).join(' '),
  mentions: Array.from(ids, (id, index) => ({
    start: index * 3,
    end: index * 3 + 2,
    target: ChipTarget.Thread({ thread: ThreadId.make(id) }),
  })),
})

test('a broadcast can start a listener but an addressed post goes only to its recipient', () => {
  const listeners: ReadonlyArray<ThreadSummary> = members.map((member) => ({
    ...member,
    group: { id: 'release', name: 'Release' },
    status: 'Running',
    waitingFor: ['Room: Release', 'tests'],
    listening: true,
  }))

  const checks = listeners.map(({ listening: _, ...check }) => check)

  expect(roomDraftCheck(addressed(''), members).reach).toBe('No mention, so nobody starts')
  expect(roomDraftCheck(addressed(''), checks).reach).toBe('No mention, so nobody starts')

  expect(roomDraftCheck(addressed(''), listeners).reach).toBe(
    'No mention. Only listening members may start.',
  )

  expect(roomDraftCheck(addressed('a'), listeners).reach).toBe('Sends to a')
})

test('the ninth chip is allowed only if it names an existing recipient', () => {
  expect(roomDraftCheck(addressed('abcdefgha'), members)).toMatchObject({
    valid: true,
    reach: 'Sends to 8 members',
  })

  expect(roomDraftCheck(addressed('abcdefghi'), members).valid).toBe(false)
})

const post = RoomPostId.make('submitted')

const outgoing: NonNullable<RoomDraft['outgoing']> = {
  message: addressed('a'),
  request: {
    room: RoomId.make('release'),
    project: '/work',
    group: 'release',
    post,
    ...addressed('a'),
  },
  status: 'Saving',
  reason: null,
  since: 0,
  unconfirmed: false,
}

test('only an intact submitted prefix is stripped, and only before its reset renders', () => {
  const before = { base: null, message: addressed('ab'), caret: { start: 5, end: 5 } }

  expect(rebaseRoomEdit(outgoing, before)).toEqual({
    message: {
      text: ' @b',
      mentions: [{ start: 1, end: 3, target: ChipTarget.Thread({ thread: ThreadId.make('b') }) }],
    },
    caret: { start: 3, end: 3 },
  })

  expect(
    rebaseRoomEdit(outgoing, { ...before, message: { text: '@', mentions: [] } }),
  ).toBeUndefined()

  expect(
    rebaseRoomEdit(outgoing, { ...before, message: { text: '@a', mentions: [] } }),
  ).toBeUndefined()

  expect(rebaseRoomEdit(outgoing, { ...before, base: post })?.message).toEqual(addressed('ab'))
})

test('a draft and a refused post name every member that left', () => {
  const threads = [ThreadId.make('x'), ThreadId.make('z')]
  const refused = new RoomError({ reason: 'NotMember', threads })
  const expected = 'x, z left the group. Remove their mentions to post.'

  expect(roomDraftCheck(addressed('xz'), members).alert).toBe(expected)
  expect(roomPostFailureText(refused, (id) => id)).toBe(expected)
})

test('an edit keeps departed chips but makes newly dropped foreign references plain text', () => {
  const before = { ...blankRoomDraft, message: addressed('z') }
  const after = roomEdit(before, addressed('zxa'), members)

  expect(after).toEqual({
    text: '@z @x @a',
    mentions: [
      { start: 0, end: 2, target: ChipTarget.Thread({ thread: ThreadId.make('z') }) },
      { start: 6, end: 8, target: ChipTarget.Thread({ thread: ThreadId.make('a') }) },
    ],
  })

  expect(roomDraftCheck(after, members)).toMatchObject({
    valid: false,
    alert: 'z left the group. Remove the mention to post.',
  })
})
