import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { sidebarOrder } from './sidebar-order.ts'
import { pickSelection } from './sidebar-selection.ts'

const loose: ThreadSummary = {
  id: ThreadId.make('loose'),
  project: '/alpha',
  projectName: 'Alpha',
  title: 'Notes',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const group = { id: 'api', name: 'Release' }
const member = { ...loose, id: ThreadId.make('member'), group }
const pin = { ...loose, id: ThreadId.make('pin'), pinnedAt: 4 }
const other = { ...loose, id: ThreadId.make('other'), project: '/beta' }
const archived = { ...loose, id: ThreadId.make('archived'), archivedAt: 0 }

test('anchors a reverse range by ID in the current sidebar order and shrinks from the same end', () => {
  const first = pickSelection([member, loose, pin], null, member.id, 'Toggle')

  const rows = sidebarOrder(
    { preview: false, threads: [member, loose, pin] },
    { view: 'Threads', search: null, collapsed: [] },
  )

  const range = pickSelection(rows, first, pin.id, 'Range')

  expect(range).toEqual({
    project: '/alpha',
    anchor: member.id,
    expectedMemberships: [
      { thread: pin.id, group: null },
      { thread: loose.id, group: null },
      { thread: member.id, group: 'api' },
    ],
  })

  const moved = [{ ...loose, group }, { ...member, group: { id: 'ui', name: 'Release' } }, pin]

  expect(pickSelection(moved, range, loose.id, 'Range')).toEqual({
    project: '/alpha',
    anchor: member.id,
    expectedMemberships: [
      { thread: loose.id, group: null },
      { thread: member.id, group: 'api' },
    ],
  })
})

test('retains observed membership until deselection, including when the anchor is removed', () => {
  const first = pickSelection([loose], null, loose.id, 'Range')
  const rows = [{ ...loose, group }, member]
  const both = pickSelection(rows, first, member.id, 'Toggle')

  expect(both).toEqual({
    project: '/alpha',
    anchor: member.id,
    expectedMemberships: [
      { thread: loose.id, group: null },
      { thread: member.id, group: 'api' },
    ],
  })

  const remaining = pickSelection(rows, both, member.id, 'Toggle')

  expect(remaining).toEqual({
    project: '/alpha',
    anchor: loose.id,
    expectedMemberships: [{ thread: loose.id, group: null }],
  })

  expect(pickSelection(rows, remaining, loose.id, 'Toggle')).toBeNull()
})

test('ignores missing, archived and foreign targets and skips ineligible rows inside a range', () => {
  const rows = [loose, archived, other, member]
  const first = pickSelection(rows, null, loose.id, 'Toggle')

  expect(pickSelection(rows, null, archived.id, 'Toggle')).toBeNull()
  expect(pickSelection(rows, first, other.id, 'Toggle')).toBe(first)
  expect(pickSelection(rows, first, pin.id, 'Range')).toBe(first)

  expect(pickSelection(rows, first, member.id, 'Range')?.expectedMemberships).toEqual([
    { thread: loose.id, group: null },
    { thread: member.id, group: 'api' },
  ])
})

test('starts a fresh range at the target when filtering hides the anchor', () => {
  const first = pickSelection([pin], null, pin.id, 'Toggle')

  expect(pickSelection([loose, member], first, member.id, 'Range')).toEqual({
    project: '/alpha',
    anchor: member.id,
    expectedMemberships: [{ thread: member.id, group: 'api' }],
  })
})
