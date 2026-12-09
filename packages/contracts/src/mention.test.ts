import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { AttachmentId } from './input-attachment.ts'
import { mentionsFit } from './mention.ts'
import type { Mention } from './mention.ts'
import { ThreadEvent } from './thread-event.ts'
import { TurnItem } from './turn-item.ts'

const screen = { id: AttachmentId.make('a'.repeat(64)), name: 'screen.png' }
const diagram = { id: AttachmentId.make('b'.repeat(64)), name: 'diagram.png' }
const lowHalf = { id: AttachmentId.make('c'.repeat(64)), name: '\uDE00 map.png' }
const highHalf = { id: AttachmentId.make('d'.repeat(64)), name: 'map.png \uD83D' }
const overlapping = { id: AttachmentId.make('e'.repeat(64)), name: 'png then' }

const image = (start: number, end: number, attachmentId = screen.id): Mention => ({
  start,
  end,
  target: { _tag: 'Image', attachmentId },
})

const text = '  😀 screen.png then diagram.png'

test('accepts ordered image ranges counted in UTF-16 units over the exact text', () => {
  expect(text.slice(5, 15)).toBe('screen.png')
  expect(mentionsFit(text, [], [])).toBe(true)

  expect(mentionsFit(text, [image(5, 15), image(21, 32, diagram.id)], [screen, diagram])).toBe(true)
})

test.each([
  ['an empty range', [image(5, 5)]],
  ['a reversed range', [image(15, 5)]],
  ['a range past the end', [image(21, 33, diagram.id)]],
  ['an overlap', [image(5, 15), image(12, 20, overlapping.id)]],
  ['ranges out of order', [image(21, 32, diagram.id), image(5, 15)]],
  ['a label that differs from the name', [image(4, 15)]],
  ['an image outside the input', [image(5, 15, lowHalf.id)]],
] as const)('rejects %s', (_, mentions) => {
  expect(mentionsFit(text, mentions, [screen, diagram, lowHalf, overlapping])).toBe(false)
})

test('rejects a range that splits a surrogate pair even when the label matches', () => {
  const startSplit = '😀 map.png'
  const endSplit = 'map.png 😀'

  expect(mentionsFit(startSplit, [image(1, 10, lowHalf.id)], [lowHalf])).toBe(false)
  expect(mentionsFit(endSplit, [image(0, 9, highHalf.id)], [highHalf])).toBe(false)
  expect(mentionsFit(`x${lowHalf.name}`, [image(1, 10, lowHalf.id)], [lowHalf])).toBe(true)
  expect(mentionsFit(`${highHalf.name}x`, [image(0, 9, highHalf.id)], [highHalf])).toBe(true)
})

const file = (start: number, end: number, path: string): Mention => ({
  start,
  end,
  target: { _tag: 'File', path },
})

test('accepts a file range whose text is @ plus the relative path', () => {
  const fileText = 'Fix @src/quote..draft.ts now'

  expect(mentionsFit(fileText, [file(4, 24, 'src/quote..draft.ts')], [])).toBe(true)
})

test.each([
  ['a path without the @', 'src/a.ts', 'src/a.ts'],
  ['an absolute path', '@/etc/hosts', '/etc/hosts'],
  ['a parent segment', '@src/../a.ts', 'src/../a.ts'],
  ['a leading parent segment', '@../a.ts', '../a.ts'],
  ['a label for another path', '@src/b.ts', 'src/a.ts'],
] as const)('rejects a file mention with %s', (_, label, path) => {
  expect(mentionsFit(label, [file(0, label.length, path)], [])).toBe(false)
})

const worker = (label: string): Mention => ({
  start: 0,
  end: label.length,
  target: { _tag: 'Worker', thread: ThreadId.make('worker') },
})

test('accepts a worker range whose text is @ and a name on one line', () => {
  expect(mentionsFit('@Quote reopen test', [worker('@Quote reopen test')], [])).toBe(true)
})

test.each([
  ['no @', 'Quote reopen test'],
  ['only the @', '@'],
  ['a space after the @', '@ Quote'],
  ['a line break', '@Quote\nreopen'],
  ['a carriage return', '@Quote\rreopen'],
  ['a line separator', '@Quote\u2028reopen'],
  ['a paragraph separator', '@Quote\u2029reopen'],
])('rejects a worker mention with %s', (_, label) => {
  expect(mentionsFit(label, [worker(label)], [])).toBe(false)
})

test.each([
  ['/testing', true],
  ['testing', false],
  ['/fix-ci', false],
])('checks that a skill range %s is / plus the skill name', (label, fits) => {
  const target = { _tag: 'Skill', name: 'testing', source: 'Project' } as const

  expect(mentionsFit(label, [{ start: 0, end: label.length, target }], [])).toBe(fits)
})

test('reads input saved before mentions existed with no mentions', () => {
  const queued = Schema.decodeUnknownSync(ThreadEvent)({
    _tag: 'InputQueued',
    sequence: 1,
    recordedAt: null,
    inputId: 'saved',
    text: 'screen.png',
    delivery: 'Interrupt',
  })

  const message = Schema.decodeUnknownSync(TurnItem)({ _tag: 'UserMessage', text: 'screen.png' })

  expect(queued).toMatchObject({ _tag: 'InputQueued', attachments: [], mentions: [] })

  expect(message).toEqual({
    _tag: 'UserMessage',
    text: 'screen.png',
    attachments: [],
    mentions: [],
  })
})
