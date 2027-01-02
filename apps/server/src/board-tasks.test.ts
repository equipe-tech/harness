import { expect, test } from 'bun:test'

import { AttemptId, BoardTaskId } from '@harness/contracts/board'
import type { BoardAction, BoardTask } from '@harness/contracts/board'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { changeBoardTask, readyBoardTasks } from './board-tasks.ts'

const member = {
  threadId: ThreadId.make('developer'),
  runId: RunId.make('first'),
  operation: 'a'.repeat(64),
}

const peer = { ...member, threadId: ThreadId.make('reviewer') }

const fix: BoardTask = {
  id: BoardTaskId.make('fix'),
  version: 1,
  author: peer.threadId,
  title: 'Fix import',
  expected: 'Build passes',
  needs: [],
  state: { _tag: 'Open' },
}

const review: BoardTask = { ...fix, id: BoardTaskId.make('review'), needs: [fix.id] }
const docs: BoardTask = { ...fix, id: BoardTaskId.make('docs') }
const attempt = AttemptId.make('attempt:' + 'b'.repeat(64))
const binding = { attempt, member: member.threadId, run: member.runId }
const claimed: BoardTask = { ...fix, state: { _tag: 'Claimed', ...binding } }
const suspended: BoardTask = { ...fix, state: { _tag: 'Suspended', ...binding } }
const release: BoardAction = { _tag: 'Release', task: fix.id, attempt }
const block: BoardAction = { _tag: 'Block', task: fix.id, attempt, reason: 'Missing package' }

const resolve: BoardAction = {
  _tag: 'Resolve',
  task: fix.id,
  attempt,
  resolution: 'Installed package',
}

const cancel = { _tag: 'Cancel', task: fix.id, version: 1, reason: 'Import removed' } as const

const complete: BoardAction = {
  _tag: 'Complete',
  task: fix.id,
  attempt,
  result: 'Updated import',
  evidence: 'Build passed',
}

const edit = (task: BoardTask, needs: ReadonlyArray<BoardTaskId>): BoardAction => ({
  _tag: 'Edit',
  task: task.id,
  version: task.version,
  needs,
  reason: 'New order',
})

const applyBoardAction = (tasks: ReadonlyArray<BoardTask>, action: BoardAction, actor = member) =>
  Effect.runSync(changeBoardTask(tasks, action, actor))[0]

const boardRefusal = (tasks: ReadonlyArray<BoardTask>, action: BoardAction, actor = member) =>
  Effect.runSync(Effect.flip(changeBoardTask(tasks, action, actor))).reason

test('creates an attributed task while fewer than 128 tasks are unfinished', () => {
  const create: BoardAction = {
    _tag: 'Create',
    tasks: [{ title: 'Review fix', expected: 'Findings', needs: [fix.id] }],
  }

  const tasks = Array.from({ length: 126 }, (_, i) => ({
    ...docs,
    id: BoardTaskId.make(String(i)),
  }))

  const finished = [
    applyBoardAction([claimed], complete),
    { ...applyBoardAction([docs], { ...cancel, task: docs.id }), id: BoardTaskId.make('dropped') },
  ]

  expect(applyBoardAction([...finished, ...tasks, docs], create)).toEqual({
    id: BoardTaskId.make('task:' + 'a'.repeat(64) + ':0'),
    version: 1,
    author: ThreadId.make('developer'),
    title: 'Review fix',
    expected: 'Findings',
    needs: [BoardTaskId.make('fix')],
    state: { _tag: 'Open' },
  })

  expect(boardRefusal([], create)).toBe('InvalidDependency')
  expect(boardRefusal([...finished, ...tasks, docs, review], create)).toBe('Limit')
})

test('rejects foreign references and direct or transitive cycles but accepts shared prerequisites', () => {
  const report = { ...docs, needs: [review.id] }
  const tasks = [fix, review, report]

  for (const id of [BoardTaskId.make('foreign'), fix.id, report.id]) {
    expect(boardRefusal(tasks, edit(fix, [id]))).toBe('InvalidDependency')
  }

  expect(applyBoardAction(tasks, edit(docs, [fix.id, review.id])).needs).toEqual([
    fix.id,
    review.id,
  ])
})

test('a refused claim escapes the invisible characters of the titles that it waits for', () => {
  const tasks = [{ ...fix, title: 'A\u2028\u009fB' }, review]

  const { work } = Effect.runSync(
    Effect.flip(changeBoardTask(tasks, { _tag: 'Claim', task: review.id }, member)),
  )

  expect(work).toEqual([String.raw`"A\u2028\u009fB"`])
})

test('claims in snapshot order without substituting a different task for a requested ID', () => {
  const tasks = [review, fix, docs]

  expect(readyBoardTasks(tasks)).toEqual([fix.id, docs.id])
  expect(boardRefusal(tasks, { _tag: 'Claim', task: review.id })).toBe('NotReady')
  expect(boardRefusal([fix], { _tag: 'Claim', task: docs.id })).toBe('NotFound')
  expect(applyBoardAction(tasks, { _tag: 'Claim', task: docs.id }).id).toBe(docs.id)

  expect(applyBoardAction(tasks, { _tag: 'Claim' })).toEqual({
    ...fix,
    state: {
      _tag: 'Claimed',
      attempt: AttemptId.make('attempt:' + 'a'.repeat(64)),
      member: ThreadId.make('developer'),
      run: RunId.make('first'),
    },
  })

  expect(readyBoardTasks(tasks)).toEqual([fix.id, docs.id])
})

test('a held task is reserved for its owner, who alone edits it or claims it again by ID', () => {
  const later = { ...member, runId: RunId.make('next'), operation: 'c'.repeat(64) }

  for (const task of [claimed, suspended]) {
    expect(boardRefusal([task, docs], { _tag: 'Claim' }, later)).toBe('Busy')
    expect(boardRefusal([task, docs], { _tag: 'Claim', task: docs.id }, later)).toBe('Busy')
    expect(boardRefusal([task], { _tag: 'Claim', task: fix.id }, peer)).toBe('NotReady')
    expect(boardRefusal([task], cancel)).toBe('NotOwner')
    expect(boardRefusal([task], resolve)).toBe('NotReady')
    expect(boardRefusal([task, docs], edit(fix, [docs.id]), peer)).toBe('NotOwner')

    expect(applyBoardAction([task, docs], edit(fix, [docs.id]))).toMatchObject({
      needs: [docs.id],
      state: task.state,
    })

    expect(applyBoardAction([task], { _tag: 'Claim', task: fix.id }, later).state).toEqual({
      _tag: 'Claimed',
      attempt: AttemptId.make('attempt:' + 'c'.repeat(64)),
      member: ThreadId.make('developer'),
      run: RunId.make('next'),
    })
  }
})

test.each([release, block, complete])(
  '$_tag requires the exact live owner and attempt',
  (action) => {
    expect(boardRefusal([claimed], action, peer)).toBe('NotOwner')
    expect(boardRefusal([suspended], action)).toBe('Uncertain')

    const released = applyBoardAction([claimed], release)
    const reclaimed = applyBoardAction([released], { _tag: 'Claim' })

    expect(boardRefusal([released], action)).toBe('NotOwner')
    expect(boardRefusal([reclaimed], action)).toBe('NotOwner')
  },
)

test('a peer can resolve a blocker without losing replanned prerequisites', () => {
  const blocked = applyBoardAction([claimed], block)
  const replanned = applyBoardAction([blocked, docs], edit(fix, [docs.id]), peer)

  expect(replanned.state).toEqual({
    _tag: 'Blocked',
    reason: 'Missing package',
    member: ThreadId.make('developer'),
    attempt,
  })

  expect(readyBoardTasks([blocked])).toEqual([])

  const resolved = applyBoardAction([replanned, docs], resolve, peer)

  expect(resolved.state).toEqual({ _tag: 'Open' })
  expect(readyBoardTasks([resolved, docs])).toEqual([docs.id])
  expect(boardRefusal([resolved], resolve)).toBe('NotReady')
})

test('completion retains evidence and ownership and unlocks only fully satisfied tasks', () => {
  const completed = applyBoardAction([claimed], complete)
  const report = { ...docs, needs: [fix.id, review.id] }

  expect(completed.state).toEqual({
    _tag: 'Completed',
    ...binding,
    result: 'Updated import',
    evidence: 'Build passed',
  })

  expect(readyBoardTasks([review, report, completed])).toEqual([review.id])
  expect(boardRefusal([completed], cancel)).toBe('NotReady')
  expect(boardRefusal([completed, docs], edit(fix, [docs.id]))).toBe('NotReady')
})

test('any member discards blocked work and frees its dependents without a cycle', () => {
  const blocked = applyBoardAction([claimed], block)
  const tasks = [blocked, review]

  expect(boardRefusal(tasks, { ...cancel, replacedBy: [review.id] }, peer)).toBe(
    'InvalidDependency',
  )

  const [cancelled, freed] = Effect.runSync(
    changeBoardTask(tasks, { ...cancel, replacedBy: [] }, peer),
  )

  expect(cancelled.state).toEqual({ _tag: 'Cancelled', reason: 'Import removed' })
  expect(freed).toEqual({ ...review, needs: [] })
  expect(boardRefusal([cancelled], cancel)).toBe('NotReady')
  expect(boardRefusal([cancelled], edit(fix, []))).toBe('NotReady')
  expect(boardRefusal([cancelled, docs], edit(docs, [fix.id]))).toBe('InvalidDependency')
})

test('replacing a guaranteed task keeps the guarantee on its replacements', () => {
  const changes = Effect.runSync(
    changeBoardTask(
      [{ ...fix, guaranteed: true }, docs, review],
      {
        ...cancel,
        replacedBy: [docs.id],
      },
      peer,
    ),
  )

  expect(changes.slice(1)).toEqual([
    { ...docs, guaranteed: true },
    { ...review, needs: [docs.id] },
  ])
})
