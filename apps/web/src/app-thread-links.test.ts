import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadLinks } from './app-thread-links.ts'
import { changedArchive } from './workspace/components/ThreadArchive.ts'
import { linkTarget } from './workspace/components/ThreadLink.ts'

const thread = (id: string): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title: id,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

test('keeps the links of a parent and its side chat, and shares one target map in a project', () => {
  const threads = [
    thread('first'),
    thread('second'),
    { ...thread('elsewhere'), project: '/work/other' },
  ]

  const workspace = AsyncResult.success({ threads, preview: false })
  const state = { threadChanges: [], archives: {} }
  const first = ThreadId.make('first')
  const second = ThreadId.make('second')
  const links = threadLinks(workspace, state, first)

  expect(threadLinks(workspace, { ...state }, first)).toBe(links)

  const beside = threadLinks(workspace, state, second)

  expect(beside.threads).toBe(links.threads)

  expect(beside.groups).toBe(links.groups)

  expect([
    linkTarget(links, second),
    linkTarget(beside, second),
    linkTarget(beside, first),
  ]).toEqual([
    { title: 'second', status: 'Idle', archived: false, reachable: true },
    { title: 'second', status: 'Idle', archived: false, reachable: false },
    { title: 'first', status: 'Idle', archived: false, reachable: true },
  ])

  for (let render = 0; render < 3; render += 1) {
    expect(threadLinks(workspace, state, first)).toBe(links)
    expect(threadLinks(workspace, state, second)).toBe(beside)
  }

  const elsewhere = threadLinks(workspace, state, ThreadId.make('elsewhere'))

  expect(Object.keys(elsewhere.threads)).toEqual(['elsewhere'])

  for (let visit = 0; visit < 20; visit += 1) {
    threadLinks(workspace, state, ThreadId.make(`visit-${visit}`))
  }

  const returned = threadLinks(workspace, state, first)

  expect(returned).not.toBe(links)

  expect(returned.threads).toBe(links.threads)

  const archived = threadLinks(
    workspace,
    { ...state, archives: changedArchive({}, second, { target: 'Archived' }) },
    first,
  )

  expect([links.threads[second], archived.threads[second]]).toMatchObject([
    { archived: false, reachable: true },
    { archived: true, reachable: false },
  ])

  const running = AsyncResult.success({
    threads: [thread('first'), { ...thread('second'), status: 'Running' as const }],
    preview: false,
  })

  expect(threadLinks(running, state, first).threads[second]?.status).toBe('Running')
})
