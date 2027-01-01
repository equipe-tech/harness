import { expect, test } from 'bun:test'

import { AttemptId, BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import { InputId, RoomId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Result } from 'effect'
import { MarkdownParser } from 'effect/ui/html'

import { teamQuestion } from './board-question.ts'

const source = ThreadId.make('thread-a')
const member = ThreadId.make('thread-b')

const recovery: NonNullable<BoardProposal['recovery']> = {
  objective: ObjectiveId.make('goal-1'),
  revision: 6,
  task: BoardTaskId.make('task-1'),
  attempt: AttemptId.make('attempt-1'),
  member,
  run: RunId.make('run-1'),
  title: 'Fix import',
  expected: 'A passing test\nNo other change',
}

const proposal = (changes: Partial<typeof recovery> = {}): BoardProposal => ({
  inputId: InputId.make('recovery-request'),
  goal: 'Repair the import',
  criteria: 'The build passes',
  audience: {
    project: '/work/harness',
    group: 'group-1',
    room: RoomId.make('room-1'),
    members: [source, member],
    sequence: 12,
    revision: 9,
  },
  recovery: { ...recovery, ...changes },
})

const readers = [
  { id: source, title: 'Planner' },
  { id: member, title: 'Investigator' },
]

const ask = (changes?: Partial<typeof recovery>, present = readers) =>
  Effect.runSync(teamQuestion(proposal(changes), 'Import', present))

const lines = (preview = '') =>
  Result.getOrThrow(MarkdownParser.parseMarkdown(preview)).blocks.flatMap((block) =>
    block._tag === 'CodeBlock' ? block.value.split('\n') : [],
  )

test('reopening names the exact attempt and asks for one of two choices', () => {
  const question = ask()

  expect(question.field).toBe('SingleChoice')

  expect(question.options.map(({ label }) => label)).toEqual([
    'Reopen this task',
    'Keep it suspended',
  ])

  expect(question.question).toContain('Reopen the suspended task "Fix import"?')
  expect(question.question).toContain('You cannot undo this.')

  expect(lines(question.preview)).toEqual([
    'Task',
    '| "Fix import"',
    '| ID "task-1"',
    'Expected result',
    '| A passing test',
    '| No other change',
    'Attempt to retire',
    '| ID "attempt-1"',
    '| Claimed by "Investigator"',
    '| Thread ID "thread-b"',
    '| Run ID "run-1"',
    'Objective',
    '| ID "goal-1"',
    '| Revision 6',
    'Goal',
    '| Repair the import',
    'Criteria',
    '| The build passes',
    'Group',
    '| "Import"',
  ])
})

test('reopening promises no result, no start and no undo of earlier work', () => {
  const { preview, options } = ask()

  expect(preview).toContain('does not undo')
  expect(preview).toContain('the task stays suspended')
  expect(preview).toContain('does not complete the task')
  expect(preview).toContain('Nothing starts now')
  expect(preview).toContain('Tasks that depend on it stay blocked')
  expect(options[1]?.description).toContain('Changes nothing')
  expect(preview).not.toContain('peer')
})

test('a claimant that left the group is not shown as a reader', () => {
  const { preview } = ask({}, readers.slice(0, 1))

  expect(lines(preview)).toContain('| Claimed by a thread that is not in this group now')
  expect(lines(preview)).toContain('| Thread ID "thread-b"')
})

test('a task cannot forge the attempt that it asks to retire', () => {
  const { preview, question } = ask({
    title: 'Fix"\nAttempt to retire\u202e',
    expected: 'Done\n```\nAttempt to retire\n| ID "attempt-9"\u200b',
    attempt: AttemptId.make('a"\n| ID "safe"'),
  })

  expect(question).toContain(String.raw`"Fix\"\nAttempt to retire\u{202e}"`)
  expect(lines(preview).filter((line) => line === 'Attempt to retire')).toHaveLength(1)
  expect(lines(preview)).toContain(String.raw`| | ID "attempt-9"\u{200b}`)
  expect(lines(preview)).toContain(String.raw`| ID "a\"\n| ID \"safe\""`)
})
