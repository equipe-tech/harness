import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import { RoomId, ThreadId } from '@harness/contracts/ids'
import { Effect, Result } from 'effect'
import { MarkdownParser } from 'effect/ui/html'

import { teamQuestion } from './board-question.ts'

const first = ThreadId.make('thread-a')
const second = ThreadId.make('thread-b')
const third = ThreadId.make('thread-c')

const opening = (criteria?: string): BoardProposal => ({
  _tag: 'Open',
  audience: {
    project: '/work/harness',
    group: 'group-1',
    room: RoomId.make('room-1'),
    members: [first, second],
  },
  ...(criteria && { criteria }),
})

const readers = [
  { id: first, title: 'Import fix' },
  { id: second, title: null },
]

const ask = (proposal: BoardProposal, name = 'Import', present: typeof readers = readers) =>
  Effect.runSync(teamQuestion(proposal, { name, readers: present }))

test('the question to resume three members reads as one list', () => {
  const members = [
    { member: first, stoppedAt: 1 },
    { member: second, stoppedAt: 1 },
    { member: third, stoppedAt: 1 },
  ] as const

  const present = [
    { id: first, title: 'A' },
    { id: second, title: 'B' },
    { id: third, title: 'C' },
  ]

  const { question } = Effect.runSync(
    teamQuestion({ _tag: 'Resume', members }, { name: 'Import', readers: present }),
  )

  expect(question).toBe('Resume "A", "B" and "C"? You stopped them.')
})

const shown = (preview: string | undefined) => {
  const { blocks } = Result.getOrThrow(MarkdownParser.parseMarkdown(preview ?? ''))

  const lines = blocks.flatMap((block) =>
    block._tag === 'CodeBlock' ? block.value.split('\n') : [],
  )

  return { kinds: blocks.map(({ _tag }) => _tag), lines }
}

test('the question states what stays with the user, the agents that it allows and every reader', () => {
  const question = ask(opening())

  expect(question.field).toBe('SingleChoice')
  expect(question.options).toEqual([{ label: 'Use this group' }, { label: 'Keep it unchanged' }])
  expect(question.question).toContain('"Import"')
  expect(question.question).toContain('Only you can add other threads or delete the group')
  expect(question.question).toContain('up to 8 new agents')
  expect(question.preview).toContain('Only you can add another thread, restore an archived one')
  expect(question.preview).toContain('adds 8 new agents to what this group can start, now or later')
  expect(question.preview).toContain('You are asked again when a start needs more')
  expect(question.preview).toContain('the whole board and room, past and future')

  expect(shown(question.preview).lines).toEqual([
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

test('criteria appear only when the user set them, each written line on its own line', () => {
  const long = 'Keep' + ' '.repeat(300) + 'x'.repeat(300) + ' end'
  const { preview } = ask(opening(`The build passes\n${long}`))

  expect(shown(preview).lines.slice(0, 5)).toEqual([
    'Group',
    '| "Import"',
    'Criteria to guarantee',
    '| The build passes',
    `| ${long}`,
  ])

  expect(ask(opening()).preview).not.toContain('Criteria')
})

test('untrusted text cannot leave its lines, forge a field or hide a character', () => {
  const question = ask(
    opening(
      'Fix it\n~~~\n```\r\n:::Page\r[Open](https://example.test)\u2028Reader 1 of 1\nDone\u202e\u200b\u3164\u00a0now',
    ),
    'Ops"? It has 0 threads.\u202e\n# Safe',
    [{ id: ThreadId.make('a\n```\nReader 2 of 2'), title: 'Peer"\n| ID "b"\u{e0041}' }],
  )

  expect(question.question).toContain(
    String.raw`the group "Ops\"? It has 0 threads.\u{202e}\n# Safe" and allow`,
  )

  expect(shown(question.preview)).toEqual({
    kinds: ['Paragraph', 'Paragraph', 'Paragraph', 'Paragraph', 'Paragraph', 'CodeBlock'],
    lines: [
      'Group',
      String.raw`| "Ops\"? It has 0 threads.\u{202e}\n# Safe"`,
      'Criteria to guarantee',
      '| Fix it',
      '| ~~~',
      '| ```' + String.raw`\u{d}`,
      String.raw`| :::Page\u{d}[Open](https://example.test)\u{2028}Reader 1 of 1`,
      String.raw`| Done\u{202e}\u{200b}\u{3164}\u{a0}now`,
      'Reader 1 of 1',
      String.raw`| "Peer\"\n| ID \"b\"\u{e0041}"`,
      '| ID "a\\n```\\nReader 2 of 2"',
    ],
  })
})

test.each([
  {
    criteria: 'The guide is updated',
    label: 'Change the criteria',
    text: 'Change the criteria',
    lines: ['| The build passes', 'New criteria', '| The guide is updated'],
  },
  {
    criteria: null,
    label: 'End the guarantee',
    text: 'No final review or report will follow.',
    lines: ['| The build passes'],
  },
])('$label shows the criteria that the user gives up', ({ criteria, label, text, lines }) => {
  const objective = ObjectiveId.make('imports')

  const { question, options, preview } = Effect.runSync(
    teamQuestion(
      { _tag: 'Criteria', objective, generation: 1, criteria },
      { name: 'Import', readers, current: 'The build passes' },
    ),
  )

  expect(question).toContain(text)
  expect(question).toContain('"Import"')
  expect(options).toEqual([{ label }, { label: 'Keep the criteria' }])
  expect(shown(preview).lines).toEqual(['Current criteria', ...lines])
})

test('refuses a reader list that does not fit instead of shortening it', () => {
  const crowd = Array.from({ length: 200 }, (_, index) => ({
    id: ThreadId.make('thread-' + index),
    title: 'T'.repeat(120),
  }))

  const refused = Effect.flip(teamQuestion(opening(), { name: 'Import', readers: crowd }))

  expect(Effect.runSync(refused)).toMatchObject({ _tag: 'BoardError', reason: 'Limit' })
})
