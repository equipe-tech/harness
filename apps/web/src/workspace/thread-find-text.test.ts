import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { findDocument, searchedRows } from './thread-find-text.ts'

const message = (role: 'User' | 'Assistant', text: string): TimelineEntry => ({
  _tag: 'Message',
  sequence: 1,
  role,
  text,
  sentAt: null,
})

const assistant = (text: string) => findDocument(message('Assistant', text), 'Thread').segments

const user = (text: string) => findDocument(message('User', text), 'Thread').segments

test.each([
  ['First **line**\nsecond line\n\nNext: 10:30', ['First line second line', 'Next: 10:30']],
  ['See [docs](https://example.org/x) now', ['See docs now']],
  ['a | b\n| --- | --- |\n| 1 | 2 |', ['a', 'b', '1', '2']],
  ['- one\n- two\n  - three', ['one', 'two', 'three']],
  ['a\n\n> quote', ['a', 'quote']],
  ['```ts\nconst a = 1\nconst b = 2\n```', ['const a = 1\nconst b = 2']],
  ['Area $x^2$ grows', ['Area x^2 grows']],
])('reads the rendered text of the reply %j', (text, expected) => {
  expect(assistant(text)).toEqual(expected)
})

test('reads a prompt as written, across its line breaks', () => {
  expect(user('Fix **this**\nand that')).toEqual(['Fix **this** and that'])
})

test('reads a bare GitHub link by the longest label it can show', () => {
  const url = 'https://github.com/equipe-tech/harness/pull/12'

  expect(assistant(`See ${url}`)).toEqual(['See equipe-tech/harness#12'])

  expect(user(`See ${url}`)).toEqual(['See equipe-tech/harness#12'])
})

test('searches messages, requests and answers but not tool work', () => {
  const answer: TimelineEntry = {
    _tag: 'Answer',
    sequence: 3,
    questions: ['Which color?', 'Which size?'],
    reply: {
      _tag: 'Answered',
      answers: [{ choices: ['Red', 'Blue'] }, { choices: [] }],
    },
  }

  const request: TimelineEntry = {
    _tag: 'ThreadRequest',
    sequence: 4,
    request: InputId.make('request'),
    target: ThreadId.make('worker'),
    text: 'Check **this**',
    sentAt: null,
    status: 'completed',
  }

  const work: TimelineEntry = {
    _tag: 'Work',
    sequence: 2,
    steps: [{ _tag: 'Thought', sequence: 2, text: 'Hidden thought' }],
    open: false,
    startedAt: null,
    finishedAt: null,
  }

  const documents = searchedRows([message('User', 'Hi'), work, answer, request]).map((entry) =>
    findDocument(entry, 'Thread'),
  )

  expect(documents).toEqual([
    { row: '1', segments: ['Hi'] },
    { row: '3', segments: ['Which color?', 'Red, Blue', 'Which size?', 'Skipped'] },
    { row: '4', segments: ['Check this'] },
  ])
})
