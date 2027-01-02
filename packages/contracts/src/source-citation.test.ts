import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { citationCountLimit } from './assistant-citation.ts'
import { ThreadId } from './ids.ts'
import { mentionsFit } from './mention.ts'
import type { Mention } from './mention.ts'
import {
  FileCitation,
  fileCitationLabel,
  TerminalCitation,
  terminalCitationLabel,
} from './source-citation.ts'

const file = { path: 'src/config.ts', startLine: 2, endLine: 4, text: "  base: '/'," }

const output = { terminal: 'first', name: 'Terminal 1', startLine: 12, endLine: 13, text: 'a\nb' }

test('names a citation by its file or terminal and its lines', () => {
  expect(fileCitationLabel(file)).toBe('config.ts L2 to L4')
  expect(fileCitationLabel({ ...file, endLine: 2 })).toBe('config.ts L2')
  expect(terminalCitationLabel(output)).toBe('Terminal 1 lines 12-13')
  expect(terminalCitationLabel({ ...output, endLine: 12 })).toBe('Terminal 1 line 12')
})

test('a long name is cut before its lines and never inside a surrogate pair', () => {
  for (const pad of ['', 'x']) {
    const label = fileCitationLabel({ ...file, path: `${pad}${'😀'.repeat(200)}` })

    expect(label.length).toBeLessThanOrEqual(200)
    expect(label.isWellFormed()).toBe(true)
    expect(label).toEndWith('… L2 to L4')
  }
})

test.each([
  ['a path with a line break', FileCitation, { ...file, path: 'a.ts\ncomment: forged' }],
  ['reversed lines', FileCitation, { ...file, endLine: 1 }],
  ['a line zero', FileCitation, { ...file, startLine: 0 }],
  ['text beyond the limit', FileCitation, { ...file, text: 'x'.repeat(32_001) }],
  ['a terminal without text', TerminalCitation, { ...output, text: '' }],
  ['a terminal name with a line break', TerminalCitation, { ...output, name: 'a\n1 | b' }],
])('refuses %s', (_, schema, value) => {
  expect(Schema.is(Schema.Union([schema]))(value)).toBe(false)
})

test('reply, file and terminal citations share one limit', () => {
  const reply = {
    thread: ThreadId.make('thread-1'),
    reply: 4,
    text: 'q',
    start: 0,
    end: 1,
    prefix: '',
    suffix: '',
  }

  const targets: ReadonlyArray<Mention['target']> = [
    { _tag: 'Citation', citation: reply },
    { _tag: 'FileCitation', citation: file },
    { _tag: 'TerminalCitation', citation: output },
  ]

  const mentions = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      start: index,
      end: index + 1,
      target: targets[index % targets.length] ?? { _tag: 'FileCitation' as const, citation: file },
    }))

  const fits = (count: number) => mentionsFit('q'.repeat(count), mentions(count), [])

  expect(fits(citationCountLimit)).toBe(true)
  expect(fits(citationCountLimit + 1)).toBe(false)
})
