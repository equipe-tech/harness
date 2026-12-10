import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { ImageKey } from './attachment-draft.ts'
import { ChipTarget } from './message-draft.ts'
import { loadSavedDrafts, SaveDraft, savedMessage } from './saved-drafts.ts'

const file = ChipTarget.File({ path: 'src/app.ts' })
const skill = ChipTarget.Skill({ name: 'review', source: 'Project' })
const worker = ChipTarget.Worker({ thread: ThreadId.make('worker-1'), provider: 'Codex' })

test('drops image chips with their labels and keeps the other mentions on their labels', () => {
  const image = ChipTarget.Image({ key: ImageKey.make('pasted'), file: new File([], 'shot.png') })

  expect(
    savedMessage({
      text: 'See shot.png and @src/app.ts, ask @Docs to /review',
      mentions: [
        { start: 4, end: 12, target: image },
        { start: 17, end: 28, target: file },
        { start: 34, end: 39, target: worker },
        { start: 43, end: 50, target: skill },
      ],
    }),
  ).toEqual({
    text: 'See  and @src/app.ts, ask @Docs to /review',
    mentions: [
      { start: 9, end: 20, target: file },
      { start: 26, end: 31, target: worker },
      { start: 35, end: 42, target: skill },
    ],
  })
})

const loaded = (value: string) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* store.set('harness/drafts', value)

    return yield* loadSavedDrafts
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

test('restores valid drafts and ignores corrupt or unknown entries', async () => {
  const kept = {
    thread: ThreadId.make('thread-kept'),
    message: { text: 'Open @src/app.ts', mentions: [{ start: 5, end: 16, target: file }] },
    submitted: { id: ThreadId.make('thread-kept'), inputId: InputId.make('sent'), text: 'Open' },
  }

  const entries = [
    kept,
    {
      thread: 'thread-submitted',
      message: { text: 'Open', mentions: [] },
      submitted: { id: 'thread-submitted', text: 'Open' },
    },
    {
      thread: 'thread-split',
      message: { text: 'Open @src/app.ts', mentions: [{ start: 4, end: 16, target: file }] },
    },
    {
      thread: 'thread-image',
      message: {
        text: 'shot.png',
        mentions: [{ start: 0, end: 8, target: { _tag: 'Image', key: 'k' } }],
      },
    },
    {
      thread: 'thread-unknown',
      message: { text: '@x', mentions: [{ start: 0, end: 2, target: { _tag: 'Link', url: 'x' } }] },
    },
    { thread: '', message: { text: 'No thread', mentions: [] } },
    'thread-text',
  ]

  expect([await loaded(JSON.stringify(entries)), await loaded('{not json')]).toEqual([[kept], []])
})

const message = (text: string) => ({ text, mentions: [] })

const save = (thread: string, text: string) =>
  SaveDraft.make({ thread: ThreadId.make(thread), message: message(text) }).effect

test('keeps the 50 most recently edited drafts and removes a blank one', async () => {
  const threads = await Effect.gen(function* () {
    yield* Effect.forEach(
      Array.from({ length: 50 }, (_, index) => `thread-${index}`),
      (thread) => save(thread, `Draft of ${thread}`),
    )

    yield* save('thread-0', 'Edited again')

    yield* save('thread-50', 'Newest')

    yield* save('thread-2', '  ')

    return yield* loadSavedDrafts
  }).pipe(
    Effect.provide(SaveDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(threads.map(({ thread, message: { text } }) => [thread, text])).toEqual([
    ...Array.from({ length: 47 }, (_, index) => [
      `thread-${index + 3}`,
      `Draft of thread-${index + 3}`,
    ]),
    ['thread-0', 'Edited again'],
    ['thread-50', 'Newest'],
  ])
})
