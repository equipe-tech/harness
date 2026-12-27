import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { applyEdit } from './chip-text.ts'
import { submittedMentions } from './image-chips.ts'
import { copiedText, pastedEdit, pastedMessage } from './reference-text.ts'

const project = '/work/harness'
const release = ThreadId.make('release/1')

const thread: ThreadSummary = {
  id: release,
  project,
  projectName: 'harness',
  title: 'Plan\nrelease',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  group: { id: 'ship', name: 'Shipping' },
}

const own = { ...thread, id: ThreadId.make('own'), title: 'Own' }
const foreign = { ...thread, id: ThreadId.make('foreign'), project: '/other' }

const scope = { threads: [thread, own, foreign], project, from: own.id }

test('turns only the references to eligible threads and groups of a paste into chips', () => {
  const pasted = pastedMessage(
    '🚀[[thread:release%2F1]]🚀[[group:ship]], [[thread:gone]] [[thread:own]] [[thread:foreign]]',
    scope,
  )

  expect(pasted).toEqual({
    text: '🚀@Plan release🚀@Shipping, [[thread:gone]] [[thread:own]] [[thread:foreign]]',
    mentions: [
      { start: 2, end: 15, target: { _tag: 'Thread', thread: release } },
      { start: 17, end: 26, target: { _tag: 'Group', group: 'ship' } },
    ],
  })

  expect(submittedMentions({ message: pasted, images: [] })).toEqual([
    { start: 2, end: 15, target: { _tag: 'Thread', thread: release } },
    { start: 17, end: 26, target: { _tag: 'Group', group: 'ship' } },
  ])
})

test('keeps references in inline code and in a fence as text', () => {
  const text = '`[[group:ship]]` [[group:ship]]\n\n```\n[[group:ship]]\n```\n[[group:ship]]'

  expect(pastedMessage(text, scope)).toEqual({
    text: '`[[group:ship]]` @Shipping\n\n```\n[[group:ship]]\n```\n@Shipping',
    mentions: [
      { start: 17, end: 26, target: { _tag: 'Group', group: 'ship' } },
      { start: 51, end: 60, target: { _tag: 'Group', group: 'ship' } },
    ],
  })
})

const chips = (before: string, pasted: string, after = '') =>
  pastedMessage(pasted, scope, { before, after }).mentions.length

test('judges code on the whole draft around the paste and converts only the paste', () => {
  expect([
    chips('```\ncode ', '[[group:ship]]'),
    chips('`', '[[group:ship]]', '`'),
    chips('```\ncode', '\n```\n[[group:ship]]'),
    chips('[[group:ship]] ', '[[group:ship]]', ' [[group:ship]]'),
    chips('plain ', '[[group:ship]]'),
  ]).toEqual([0, 0, 1, 1, 1])
})

test('keeps the reference of a group with no other member and of an untitled thread as text', () => {
  const lonely = { ...own, group: { id: 'lonely', name: 'Lonely' } }
  const untitled = { ...thread, id: ThreadId.make('untitled'), title: '  ' }
  const text = '[[group:lonely]] [[thread:untitled]]'

  expect(pastedMessage(text, { ...scope, threads: [lonely, untitled] })).toEqual({
    text,
    mentions: [],
  })
})

test('keeps the references of a thread that is leaving as text', () => {
  const text = '[[thread:release%2F1]] [[group:ship]]'

  expect(pastedMessage(text, { ...scope, leaving: [release] })).toEqual({ text, mentions: [] })
})

test('drops a whole reference that does not fit in the message', () => {
  const full = { text: 'a'.repeat(9995), mentions: [] }

  const { value } = applyEdit(
    full,
    { start: 9995, end: 9995 },
    pastedMessage('b [[group:ship]]', scope),
  )

  expect([value.text.slice(9994), value.mentions]).toEqual(['ab ', []])
})

test('writes threads and groups as references and everything else as shown', () => {
  const text = 'See @Plan release and @Shipping with @src/a.ts'

  const copied = copiedText(text, [
    { start: 4, end: 17, target: { _tag: 'Thread', thread: release } },
    { start: 22, end: 31, target: { _tag: 'Group', group: 'ship' } },
    { start: 37, end: 46, target: { _tag: 'File', path: 'src/a.ts' } },
  ])

  expect(copied).toBe('See [[thread:release%2F1]] and [[group:ship]] with @src/a.ts')
  expect(pastedMessage(copied, scope).text).toBe(text)
})

test('copies no reference that only the label of another chip spells', () => {
  const text = '@a[[group:ship]].ts [[group:ship]] [[gro@b.ts'

  const copied = copiedText(text, [
    { start: 0, end: 19, target: { _tag: 'File', path: 'a[[group:ship]].ts' } },
    { start: 40, end: 45, target: { _tag: 'File', path: 'b.ts' } },
  ])

  expect(copied).toBe('@a[group:ship]].ts [[group:ship]] [[gro@b.ts')
})

test('leaves a pasted reference as text when the length limit leaves it inside code', () => {
  const draft = { text: 'a'.repeat(9988) + '``', mentions: [] }

  const { value } = pastedEdit(
    draft,
    { start: 9989, end: 9989 },
    '[[group:ship]]\n\nnext paragraph',
    scope,
  )

  expect(value.mentions).toEqual([])
})
