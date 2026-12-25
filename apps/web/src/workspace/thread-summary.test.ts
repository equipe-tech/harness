import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { lifecycleBlock } from './lifecycle-actions.ts'
import { threadRowDetail } from './thread-row-detail.ts'
import { archiveState, needsAttention } from './thread-summary.ts'

const running: ThreadSummary = {
  id: ThreadId.make('deploy'),
  project: '/app',
  projectName: 'app',
  title: 'Deploy the app',
  provider: 'Codex',
  status: 'Running',
  alert: null,
  lastActivityAt: 1,
  runStartedAt: 1,
}

test('a waiting thread names its wait and keeps the actions of a thread without a run', () => {
  const waiting: ThreadSummary = { ...running, waitingFor: ['Deploy', 'Smoke tests'] }

  expect(threadRowDetail(waiting, 60_000)).toBe('Waiting for Deploy and 1 more')
  expect(needsAttention(waiting)).toBe(false)
  expect(archiveState(waiting, undefined).archiveDisabled).toBe(false)
  expect(lifecycleBlock.Complete(waiting)).toBe(null)

  expect(archiveState(running, undefined).archiveDisabled).toBe(true)
  expect(lifecycleBlock.Complete(running)).toBe('Run still open')
})
