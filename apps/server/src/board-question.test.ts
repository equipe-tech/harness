import { expect, test } from 'bun:test'

import type { BoardProposal } from '@harness/contracts/board'
import { InputId, RoomId, ThreadId } from '@harness/contracts/ids'
import { Effect, Result } from 'effect'
import { MarkdownParser } from 'effect/ui/html'

import { teamQuestion } from './board-question.ts'

const first = ThreadId.make('thread-a')
const second = ThreadId.make('thread-b')

const proposal: BoardProposal = {
  inputId: InputId.make('team-request'),
  audience: {
    project: '/work/harness',
    group: 'group-1',
    room: RoomId.make('room-1'),
    members: [first, second],
    sequence: 12,
    revision: 0,
  },
  goal: 'Repair the import',
  criteria: 'The build passes',
}

const readers = [
  { id: first, title: 'Import fix' },
  { id: second, title: null },
]

const shown = (preview: string | undefined) => {
  const { blocks } = Result.getOrThrow(MarkdownParser.parseMarkdown(preview ?? ''))

  const lines = blocks.flatMap((block) =>
    block._tag === 'CodeBlock' ? block.value.split('\n') : [],
  )

  return { kinds: blocks.map(({ _tag }) => _tag), lines }
}

test('the question states the permanent effect and its preview names every reader', () => {
  const question = Effect.runSync(teamQuestion(proposal, 'Import', readers))

  expect(question.field).toBe('SingleChoice')
  expect(question.options).toEqual([{ label: 'Use this group' }, { label: 'Keep it unchanged' }])
  expect(question.question).toContain('"Import"')
  expect(question.question).toContain('2 threads')
  expect(question.question).toContain('You cannot undo this.')
  expect(question.preview).toContain('up to post 12.')

  expect(shown(question.preview).lines).toEqual([
    'Goal',
    '| Repair the import',
    'Criteria',
    '| The build passes',
    'Group',
    '| "Import"',
    'Reader 1 of 2',
    '| "Import fix"',
    '| ID "thread-a"',
    'Reader 2 of 2',
    '| Untitled',
    '| ID "thread-b"',
  ])
})

test('untrusted text cannot leave its lines, forge a field or hide a character', () => {
  const question = Effect.runSync(
    teamQuestion(
      {
        ...proposal,
        goal: 'Fix it\n~~~\n```\r\n:::Page\r[Open](https://example.test)\u2028Reader 1 of 1',
        criteria: 'Done\u202e\u200b\u3164\u00a0now',
      },
      'Ops"? It has 0 threads.\u202e\n# Safe',
      [{ id: ThreadId.make('a\n```\nReader 2 of 2'), title: 'Peer"\n| ID "b"\u{e0041}' }],
    ),
  )

  expect(question.question).toContain(
    String.raw`"Ops\"? It has 0 threads.\u{202e}\n# Safe" for this team? It has 1 thread `,
  )

  expect(shown(question.preview)).toEqual({
    kinds: ['Paragraph', 'Paragraph', 'Paragraph', 'CodeBlock'],
    lines: [
      'Goal',
      '| Fix it',
      '| ~~~',
      '| ```',
      '| :::Page',
      String.raw`| [Open](https://example.test)\u{2028}Reader 1 of 1`,
      'Criteria',
      String.raw`| Done\u{202e}\u{200b}\u{3164}\u{a0}now`,
      'Group',
      String.raw`| "Ops\"? It has 0 threads.\u{202e}\n# Safe"`,
      'Reader 1 of 1',
      String.raw`| "Peer\"\n| ID \"b\"\u{e0041}"`,
      '| ID "a\\n```\\nReader 2 of 2"',
    ],
  })
})

test('a long line wraps without losing text', () => {
  const goal = 'Keep' + ' '.repeat(300) + 'x'.repeat(300) + ' end'
  const { preview } = Effect.runSync(teamQuestion({ ...proposal, goal }, 'Import', readers))
  const { lines } = shown(preview)
  const wrapped = lines.slice(1, lines.indexOf('Criteria'))

  expect(wrapped.map((line) => line.slice(2)).join('')).toBe(goal)
  expect(wrapped.filter((line) => line.length > 80)).toEqual([])
})

test('refuses a reader list that does not fit instead of shortening it', () => {
  const crowd = Array.from({ length: 200 }, (_, index) => ({
    id: ThreadId.make('thread-' + index),
    title: 'T'.repeat(120),
  }))

  expect(Effect.runSync(Effect.flip(teamQuestion(proposal, 'Import', crowd)))).toMatchObject({
    _tag: 'BoardError',
    reason: 'Limit',
  })
})
