import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { ChipTarget } from './message-draft.ts'
import { placedDraft, placeRefusal } from './stash-place.ts'
import { joinedMessage, stashSnippet, trimmedMessage } from './stashed-draft.ts'

const file = ChipTarget.File({ path: 'a.ts' })
const worker = ChipTarget.Worker({ thread: ThreadId.make('worker'), provider: 'Codex' })

test('appends a restored draft after a blank line and keeps every chip on its label', () => {
  expect(
    joinedMessage(
      { text: 'Read @a.ts \n', mentions: [{ start: 5, end: 10, target: file }] },
      { text: '  then @a.ts', mentions: [{ start: 7, end: 12, target: file }] },
    ),
  ).toEqual({
    text: 'Read @a.ts\n\n  then @a.ts',
    mentions: [
      { start: 5, end: 10, target: file },
      { start: 19, end: 24, target: file },
    ],
  })

  const restored = { text: '  code', mentions: [] }

  expect(joinedMessage({ text: ' \n', mentions: [] }, restored)).toEqual(restored)
})

test('drops trailing space but keeps code indentation', () => {
  expect(trimmedMessage({ text: '    return 1\n\n', mentions: [] }).text).toBe('    return 1')
})

const place = { project: '/work/harness', thread: 'writing' }

const snippet = (text: string) =>
  stashSnippet({ message: { text, mentions: [] }, images: [], place })

test('shows one line of the draft and never splits a grapheme at the cut', () => {
  expect(snippet(' Fix\n  the build ')).toBe('Fix the build')

  expect(snippet(`${'a'.repeat(88)}👩‍👩‍👧 and more`)).toBe(`${'a'.repeat(88)}…`)
})

const draft = {
  id: 'draft',
  savedAt: 1,
  images: [],
  place,
  message: {
    text: '@a.ts @Docs',
    mentions: [
      { start: 0, end: 5, target: file },
      { start: 6, end: 11, target: worker },
    ],
  },
}

const thread = (id: string, project = '/work/harness') => ({ id: ThreadId.make(id), project })
const threads = [thread('writing'), thread('worker'), thread('other', '/work/other')]

test('keeps a draft whose mentions only work where it was written', () => {
  const workers = [ThreadId.make('worker')]

  expect([
    placeRefusal(draft, { project: '/work/harness', workers }, threads),
    placeRefusal(draft, { project: '/work/other', workers }, threads),
    placeRefusal(draft, { project: '/work/harness', workers: [] }, threads),
  ]).toEqual([undefined, 'OtherProject', 'OtherThread'])
})

test('turns mentions into plain text when their project and thread are gone', () => {
  const destination = { project: '/work/other', workers: [] }

  expect(placeRefusal(draft, destination, [thread('other', '/work/other')])).toBeUndefined()

  expect(placedDraft(draft, destination).message).toEqual({ text: '@a.ts @Docs', mentions: [] })
})
