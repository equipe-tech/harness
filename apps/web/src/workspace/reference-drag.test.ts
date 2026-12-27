import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { writtenReferences } from '@harness/contracts/mention'
import { threadInputLength } from '@harness/contracts/workspace-rpc'

import { ChipTarget } from './message-draft.ts'
import { droppedReference } from './reference-drag.ts'
import type { DraggedReference } from './reference-drag.ts'

const plan = {
  id: ThreadId.make('plan'),
  project: '/work',
  projectName: 'work',
  title: 'Release plan',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
} as const

const scope = { threads: [plan], project: '/work', from: ThreadId.make('main') }

const dropped = (reference: DraggedReference, text = 'See') =>
  droppedReference(
    { text, mentions: [] },
    { start: text.length, end: text.length },
    reference,
    scope,
  ).value

const worker = (coordinator: string) =>
  ({
    _tag: 'Worker',
    id: ThreadId.make('worker'),
    coordinator: ThreadId.make(coordinator),
    title: 'Audit',
    provider: 'Claude',
  }) as const

test('drops threads, project files and own workers as mentions', () => {
  expect(dropped({ _tag: 'Thread', id: plan.id })).toEqual({
    text: 'See @Release plan ',
    mentions: [{ start: 4, end: 17, target: ChipTarget.Thread({ thread: plan.id }) }],
  })

  expect(dropped({ _tag: 'File', path: '/work/src/a.ts' })).toEqual({
    text: 'See @src/a.ts ',
    mentions: [{ start: 4, end: 13, target: ChipTarget.File({ path: 'src/a.ts' }) }],
  })

  expect(dropped(worker('main')).mentions).toEqual([
    {
      start: 4,
      end: 10,
      target: ChipTarget.Worker({ thread: ThreadId.make('worker'), provider: 'Claude' }),
    },
  ])
})

test('drops a reference that the message cannot mention as text', () => {
  const url = 'https://github.com/equipe-tech/harness/pull/7'

  expect(dropped({ _tag: 'File', path: '/etc/hosts' })).toEqual({
    text: 'See `/etc/hosts` ',
    mentions: [],
  })

  expect(dropped({ _tag: 'Link', url }, '')).toEqual({ text: url + ' ', mentions: [] })

  expect(dropped({ _tag: 'Thread', id: ThreadId.make('other') }).text).toBe('See [[thread:other]] ')

  expect(dropped(worker('another')).text).toBe('See [[thread:worker]] ')
})

test('never turns a dropped path or link into a thread reference', () => {
  const path = '/etc/[[thread:secret]]/hosts'
  const url = 'https://github.com/equipe-tech/harness/pull/7#[[group:secret]]'

  const texts = [
    dropped({ _tag: 'File', path }).text,
    dropped({ _tag: 'Path', path }).text,
    dropped({ _tag: 'Link', url }).text,
  ]

  expect(texts.map((text) => writtenReferences(text))).toEqual([[], [], []])
})

test('drops a file of another checkout as text', () => {
  expect(dropped({ _tag: 'Path', path: 'src/a.ts' })).toEqual({
    text: 'See `src/a.ts` ',
    mentions: [],
  })
})

test('leaves the draft alone and reports a reference that does not fit', () => {
  const message = { text: 'x'.repeat(threadInputLength - 3), mentions: [] }
  const at = { start: message.text.length, end: message.text.length }

  const url = 'https://github.com/equipe-tech/harness/pull/7'

  for (const reference of [
    { _tag: 'File', path: '/work/src/a.ts' },
    { _tag: 'Link', url },
  ] as const) {
    expect(droppedReference(message, at, reference, scope)).toEqual({
      value: message,
      caret: at.end,
      cut: true,
    })
  }
})
