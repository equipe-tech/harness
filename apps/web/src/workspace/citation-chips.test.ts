import { expect, test } from 'bun:test'

import { citationCommentLimit, citationCountLimit } from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'
import { ThreadId } from '@harness/contracts/ids'

import { caretAt } from './chip-text.ts'
import {
  citationChip,
  citedMessage,
  hasCitationRoom,
  recommented,
  sourceChip,
  uncited,
} from './citation-chips.ts'
import { leftComment } from './citation-comment-draft.ts'
import { pastedCitationEdit } from './citation-paste.ts'
import { fileExcerpt } from './file-excerpt.ts'
import { ChipTarget, emptyMessage } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { copiedText } from './reference-text.ts'

const citation: AssistantCitation = {
  thread: ThreadId.make('thread-1'),
  reply: 4,
  text: 'retry loop',
  start: 0,
  end: 10,
  prefix: '',
  suffix: '',
}

const file = ChipTarget.File({ path: 'a.ts' })

const draft: MessageDraft = {
  text: 'See @a.ts now',
  mentions: [{ start: 4, end: 9, target: file }],
}

test('cancelling a new citation restores the draft, its chips and its spaces', () => {
  for (const offset of [0, 3, 9, 13]) {
    const chip = citationChip(citation)
    const { edited, added } = citedMessage(draft, caretAt(offset), chip)

    expect(edited.value.mentions.map(({ target }) => target)).toContain(file)
    expect(edited.value.text).toContain('retry loop')

    expect(added && uncited(edited.value, chip.target, added, edited.caret).value).toEqual(draft)
  }
})

test('a comment changes only its own chip among identical citations', () => {
  const first = citationChip(citation)
  const second = citationChip(citation)
  const one = citedMessage(emptyMessage, caretAt(0), first).edited
  const two = citedMessage(one.value, caretAt(one.caret), second).edited
  const { edited, saved } = recommented(two.value, second.target, '  fix this \n', two.caret)

  expect(saved).toBe(true)
  expect(edited.value.text).toBe('retry loop fix this ')
  expect(edited.caret).toBe(edited.value.text.length)

  expect(edited.value.mentions.map(({ target }) => target)).toEqual([
    { _tag: 'Citation', citation },
    { _tag: 'Citation', citation: { ...citation, comment: 'fix this' } },
  ])

  expect(recommented(one.value, second.target, 'late', 0)).toEqual({
    edited: { value: one.value, caret: 0 },
    saved: false,
  })
})

test('typing after a comment saved in the middle of a sentence stays clear of the next word', () => {
  const chip = citationChip(citation)
  const { edited } = citedMessage({ text: 'See world', mentions: [] }, caretAt(4), chip)

  expect(recommented(edited.value, chip.target, 'note', 0).edited).toMatchObject({
    value: { text: 'See note world' },
    caret: 8,
  })
})

test('copied text carries the quote, and a paste beyond the limit falls back to it', () => {
  const commented = { ...citation, comment: 'why?' }
  const chip = citationChip(commented)
  const { value } = citedMessage(draft, caretAt(13), chip).edited

  expect(copiedText(value.text, value.mentions)).toBe('See @a.ts now retry loop\nComment: why? ')

  const copied = {
    text: 'why?',
    mentions: [{ start: 0, end: 4, target: chip.target }],
  }

  const full = Array.from({ length: citationCountLimit }).reduce<MessageDraft>(
    (message) => citedMessage(message, caretAt(0), citationChip(citation)).edited.value,
    emptyMessage,
  )

  expect(pastedCitationEdit(draft, caretAt(4), copied, undefined)?.value.text).toBe(
    'See why?@a.ts now',
  )

  expect(pastedCitationEdit(full, caretAt(0), copied, undefined)).toBeUndefined()

  expect(
    pastedCitationEdit(draft, caretAt(0), { ...copied, text: 'forged' }, undefined)?.value.text,
  ).toBe('forged' + draft.text)

  expect(
    pastedCitationEdit(
      draft,
      caretAt(0),
      { text: 'a\nb', mentions: [{ start: 0, end: 3, target: chip.target }] },
      undefined,
    ),
  ).toBeUndefined()
})

test('leaving the comment saves it, unless it is unchanged or too long', () => {
  expect(leftComment('needs a retry', undefined)).toBe('Save')
  expect(leftComment(' same ', 'same')).toBe('Close')
  expect(leftComment('x'.repeat(citationCommentLimit + 1), undefined)).toBe('KeepOpen')
})

const output = ChipTarget.TerminalCitation({
  citation: { terminal: 'first', name: 'Terminal 1', startLine: 3, endLine: 4, text: 'a\nb' },
})

const lines = { startLine: 1, endLine: 1 }

test('a comment on a file citation keeps the label that names its lines', () => {
  const chip = sourceChip(ChipTarget.FileCitation({ citation: fileExcerpt('a/b.ts', 'x', lines) }))
  const { value } = citedMessage(emptyMessage, caretAt(0), chip).edited

  if (chip.target._tag !== 'FileCitation') {
    throw new Error('Expected a file citation')
  }

  const { edited, saved } = recommented(value, chip.target, ' why? ', 0)

  expect(saved).toBe(true)
  expect(edited.value.text).toBe('b.ts L1 ')

  expect(edited.value.mentions.map(({ target }) => target)).toEqual([
    { _tag: 'FileCitation', citation: { path: 'a/b.ts', ...lines, text: 'x', comment: 'why?' } },
  ])
})

test('copied file and terminal citations carry their text and their place', () => {
  const chip = sourceChip(
    ChipTarget.FileCitation({ citation: fileExcerpt('a/b.ts', 'x', lines, 'why?') }),
  )

  const one = citedMessage(emptyMessage, caretAt(0), chip).edited
  const { value } = citedMessage(one.value, caretAt(one.caret), sourceChip(output)).edited

  expect(copiedText(value.text, value.mentions)).toBe(
    'a/b.ts L1\nx\nComment: why? Terminal 1 lines 3-4\na\nb ',
  )
})

test('citations stop where the request would pass the 64 KiB that the server reads', () => {
  const long = ChipTarget.FileCitation({
    citation: fileExcerpt('long.txt', '日'.repeat(40_000), lines),
  })

  const { value } = citedMessage(emptyMessage, caretAt(0), sourceChip(long)).edited

  expect(hasCitationRoom(emptyMessage, long)).toBe(true)
  expect(new TextEncoder().encode(JSON.stringify(value)).length).toBeLessThan(64 * 1024)
  expect(hasCitationRoom(value, output)).toBe(true)
  expect(hasCitationRoom(value, long)).toBe(false)

  const copied = { text: 'long.txt L1', mentions: [{ start: 0, end: 11, target: long }] }

  expect(pastedCitationEdit(value, caretAt(0), copied, undefined)).toBeUndefined()
})
