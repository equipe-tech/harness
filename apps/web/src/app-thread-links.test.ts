import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadLinks } from './app-thread-links.ts'
import { changedArchive } from './workspace/components/ThreadArchive.ts'

const thread = (id: string): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title: id,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

test('keeps one resolver until the workspace, the archives or the viewed thread change', () => {
  const threads = [thread('first'), thread('second')]
  const workspace = AsyncResult.success({ threads, preview: false })
  const state = { threadChanges: [], archives: {} }
  const first = ThreadId.make('first')
  const second = ThreadId.make('second')
  const links = threadLinks(workspace, state, first)

  expect(threadLinks(workspace, { ...state }, first)).toBe(links)

  const archived = threadLinks(
    workspace,
    { ...state, archives: changedArchive({}, second, { target: 'Archived' }) },
    first,
  )

  expect([links(second)?.archived, archived(second)?.archived]).toEqual([false, true])

  expect(threadLinks(workspace, state, second)(second)?.picked).toBeUndefined()

  const running = AsyncResult.success({
    threads: [thread('first'), { ...thread('second'), status: 'Running' as const }],
    preview: false,
  })

  expect(threadLinks(running, state, first)(second)?.status).toBe('Running')
})
