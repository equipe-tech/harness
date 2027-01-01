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
  directedByUser: false,
  busy: false,
}

const peer = { ...member, threadId: ThreadId.make('reviewer') }
const directed = { ...member, directedByUser: true }
const owner = { ...member, busy: true }

const fix: BoardTask = {
  id: BoardTaskId.make('fix'),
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
const resolve: BoardAction = { _tag: 'Resolve', task: fix.id, resolution: 'Installed package' }
const cancel: BoardAction = { _tag: 'Cancel', task: fix.id, reason: 'Import removed' }

const complete: BoardAction = {
  _tag: 'Complete',
  task: fix.id,
  attempt,
  result: 'Updated import',
  evidence: 'Build passed',
}

const applyBoardAction = (tasks: ReadonlyArray<BoardTask>, action: BoardAction, actor = member) =>
  Effect.runSync(changeBoardTask(tasks, action, actor))

const boardRefusal = (tasks: ReadonlyArray<BoardTask>, action: BoardAction, actor = member) =>
  Effect.runSync(Effect.flip(changeBoardTask(tasks, action, actor))).reason

test('creates an attributed task only within the objective and its task budget', () => {
  const create: BoardAction = {
    _tag: 'Create',
    title: 'Review fix',
    expected: 'Findings',
    needs: [fix.id],
  }

  const tasks = Array.from({ length: 126 }, (_, i) => ({
    ...docs,
    id: BoardTaskId.make(String(i)),
  }))

  expect(applyBoardAction([fix, ...tasks], create)).toEqual({
    id: BoardTaskId.make('task:' + 'a'.repeat(64)),
    author: ThreadId.make('developer'),
    title: 'Review fix',
    expected: 'Findings',
    needs: [BoardTaskId.make('fix')],
    state: { _tag: 'Open' },
  })

  expect(boardRefusal([], create)).toBe('InvalidDependency')

  const cancelled = applyBoardAction([fix], cancel, directed)

  expect(boardRefusal([cancelled, review, ...tasks], create)).toBe('Limit')
})

test('rejects foreign references and direct or transitive cycles but accepts shared prerequisites', () => {
  const report = { ...docs, needs: [review.id] }
  const tasks = [fix, review, report]

  for (const id of [BoardTaskId.make('foreign'), fix.id, report.id]) {
    expect(boardRefusal(tasks, { _tag: 'Link', task: fix.id, needs: [id] })).toBe(
      'InvalidDependency',
    )
  }

  const linked = applyBoardAction(tasks, {
    _tag: 'Link',
    task: docs.id,
    needs: [fix.id, review.id],
  })

  expect(linked.needs).toEqual([fix.id, review.id])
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

test('keeps unresolved attempts reserved across runs and objectives', () => {
  expect(boardRefusal([docs], { _tag: 'Claim' }, owner)).toBe('Busy')

  for (const task of [claimed, suspended]) {
    expect(
      boardRefusal([task, docs], { _tag: 'Claim' }, { ...member, runId: RunId.make('next') }),
    ).toBe('Busy')

    expect(boardRefusal([task], { _tag: 'Claim' }, peer)).toBe('NotReady')
    expect(boardRefusal([task], cancel, directed)).toBe('Busy')
    expect(boardRefusal([task], resolve)).toBe('NotReady')

    expect(boardRefusal([task, docs], { _tag: 'Link', task: fix.id, needs: [docs.id] })).toBe(
      'NotReady',
    )
  }
})

test.each([release, block, complete])(
  '$_tag requires the exact live owner, run and attempt',
  (action) => {
    expect(boardRefusal([claimed], action, peer)).toBe('NotOwner')

    expect(boardRefusal([claimed], action, { ...owner, runId: RunId.make('later') })).toBe(
      'NotOwner',
    )

    expect(boardRefusal([suspended], action, owner)).toBe('NotOwner')

    const released = applyBoardAction([claimed], release, owner)
    const reclaimed = applyBoardAction([released], { _tag: 'Claim' })

    expect(boardRefusal([reclaimed], action, owner)).toBe('NotOwner')
  },
)

test('a peer can resolve a blocker without losing replanned prerequisites', () => {
  const blocked = applyBoardAction([claimed], block, owner)
  const linked = applyBoardAction([blocked, docs], { _tag: 'Link', task: fix.id, needs: [docs.id] })

  expect(linked.state).toEqual({
    _tag: 'Blocked',
    reason: 'Missing package',
    member: ThreadId.make('developer'),
  })

  expect(readyBoardTasks([blocked])).toEqual([])

  const resolved = applyBoardAction([linked, docs], resolve, peer)

  expect(resolved.state).toEqual({ _tag: 'Open' })
  expect(readyBoardTasks([resolved, docs])).toEqual([docs.id])
  expect(boardRefusal([resolved], resolve)).toBe('NotReady')
})

test('completion retains evidence and ownership and unlocks only fully satisfied tasks', () => {
  const completed = applyBoardAction([claimed], complete, owner)
  const report = { ...docs, needs: [fix.id, review.id] }

  expect(completed.state).toEqual({
    _tag: 'Completed',
    ...binding,
    result: 'Updated import',
    evidence: 'Build passed',
  })

  expect(readyBoardTasks([review, report, completed])).toEqual([review.id])
  expect(boardRefusal([completed], cancel, directed)).toBe('NotReady')

  expect(boardRefusal([completed, docs], { _tag: 'Link', task: fix.id, needs: [docs.id] })).toBe(
    'NotReady',
  )
})

test('only user direction cancels open or blocked work and dependents require replanning', () => {
  expect(boardRefusal([fix], cancel)).toBe('Denied')

  const cancelled = applyBoardAction([applyBoardAction([claimed], block, owner)], cancel, directed)

  expect(cancelled.state).toEqual({ _tag: 'Cancelled', reason: 'Import removed' })
  expect(readyBoardTasks([cancelled, review])).toEqual([])
  expect(boardRefusal([cancelled], cancel, directed)).toBe('NotReady')
  expect(boardRefusal([cancelled], { _tag: 'Link', task: fix.id, needs: [] })).toBe('NotReady')

  const replanned = applyBoardAction([cancelled, review], {
    _tag: 'Link',
    task: review.id,
    needs: [],
  })

  expect(readyBoardTasks([cancelled, replanned])).toEqual([review.id])
})
