import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { mentionRows } from './mention-rows.ts'

const plan: ThreadSummary = {
  id: ThreadId.make('plan'),
  project: '/work',
  projectName: 'work',
  title: 'Release plan',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: 1,
  group: { id: 'ship', name: 'Shipping' },
}

const audit: ThreadSummary = { ...plan, id: ThreadId.make('audit'), title: 'Audit' }
const worker: ThreadSummary = { ...plan, id: ThreadId.make('worker'), coordinator: plan.id }

test('keeps the same rows while threads work and workers come and go', () => {
  const rows = mentionRows([plan, audit])
  const running: ThreadSummary = { ...plan, status: 'Running', lastActivityAt: 2 }

  expect(rows).toEqual([plan, audit])
  expect(mentionRows([{ ...running, group: { id: 'ship', name: 'Shipping' } }, audit])).toBe(rows)
  expect(mentionRows([running, worker, audit])).toBe(rows)
})

test('lists new rows after a rename, a move or a thread that leaves', () => {
  const renamed = { ...plan, title: 'Launch plan' }
  const moved = { ...plan, project: '/other' }
  const regrouped = { ...plan, group: { id: 'ship', name: 'Launch' } }
  const archived = { ...plan, archivedAt: 5 }

  for (const changed of [renamed, moved, regrouped]) {
    mentionRows([plan, audit])

    expect(mentionRows([changed, audit])).toEqual([changed, audit])
  }

  mentionRows([plan, audit])

  expect(mentionRows([archived, audit])).toEqual([audit])
})
