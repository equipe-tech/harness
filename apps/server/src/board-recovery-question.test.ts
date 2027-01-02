import { expect, test } from 'bun:test'

import { AttemptId, BoardTaskId } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Result } from 'effect'
import { MarkdownParser } from 'effect/ui/html'

import { teamQuestion } from './board-question.ts'

const source = ThreadId.make('thread-a')
const member = ThreadId.make('thread-b')

const recovery: Extract<BoardProposal, { _tag: 'Recover' }> = {
  _tag: 'Recover',
  task: BoardTaskId.make('task-1'),
  attempt: AttemptId.make('attempt-1'),
  member,
  title: 'Fix import',
  expected: 'A passing test\nNo other change',
  uncertain: [],
}

const readers = [
  { id: source, title: 'Planner' },
  { id: member, title: 'Investigator' },
]

const ask = (changes: Partial<typeof recovery> = {}, present = readers) =>
  Effect.runSync(teamQuestion({ ...recovery, ...changes }, { name: 'Import', readers: present }))

const lines = (preview = '') =>
  Result.getOrThrow(MarkdownParser.parseMarkdown(preview)).blocks.flatMap((block) =>
    block._tag === 'CodeBlock' ? block.value.split('\n') : [],
  )

test('reopening names the exact attempt and asks for one of two choices', () => {
  const question = ask()

  expect(question.field).toBe('SingleChoice')

  expect(question.options.map(({ label }) => label)).toEqual(['Reopen this task', 'Keep its owner'])

  expect(question.question).toBe(
    'Take the task "Fix import" from its owner, which stopped without finishing it?',
  )

  expect(lines(question.preview)).toEqual([
    'Task',
    '| "Fix import"',
    '| ID "task-1"',
    'Expected result',
    '| A passing test',
    '| No other change',
    'Owner',
    '| Held by "Investigator"',
    '| Thread ID "thread-b"',
    '| Attempt ID "attempt-1"',
    'Group',
    '| "Import"',
  ])
})

test('reopening promises no result, no start and no undo of earlier work', () => {
  const { preview, options } = ask()

  expect(preview).toContain('does not undo')
  expect(preview).toContain('does not complete the task')
  expect(preview).toContain('nothing starts now')
  expect(preview).toContain('Tasks that depend on it stay blocked')
  expect(preview).toContain('Everything that Harness recorded for this work has ended.')
  expect(options[1]?.description).toContain('Changes nothing')
})

test('work without a confirmed result is in the question and listed before the owner', () => {
  const { question, preview } = ask({
    uncertain: ['command 7, lost before it reported a result', 'worker "Fix\u202e"'],
  })

  expect(question).toContain('Harness could not confirm the result of part of that work')
  expect(preview).toContain('It may have taken effect.')
  expect(preview).not.toContain('has ended')

  expect(lines(preview).slice(6, 10)).toEqual([
    'Not confirmed',
    '| command 7, lost before it reported a result',
    String.raw`| worker "Fix\u{202e}"`,
    'Owner',
  ])
})

test('an owner that left the group is not shown as a reader', () => {
  const { preview } = ask({}, readers.slice(0, 1))

  expect(lines(preview)).toContain('| Held by a thread that is not in this group now')
  expect(lines(preview)).toContain('| Thread ID "thread-b"')
})

test('a task cannot forge the owner that it asks to replace', () => {
  const { preview, question } = ask({
    title: 'Fix"\nOwner\u202e',
    expected: 'Done\n```\nOwner\n| Attempt ID "attempt-9"\u200b',
    attempt: AttemptId.make('a"\n| ID "safe"'),
  })

  expect(question).toContain(String.raw`"Fix\"\nOwner\u{202e}"`)
  expect(lines(preview).filter((line) => line === 'Owner')).toHaveLength(1)
  expect(lines(preview)).toContain(String.raw`| | Attempt ID "attempt-9"\u{200b}`)
  expect(lines(preview)).toContain(String.raw`| Attempt ID "a\"\n| ID \"safe\""`)
})
