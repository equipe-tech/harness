import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'

import { namedImage } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { DraftImage, ImageKey } from './attachment-draft.ts'
import { ChipTarget } from './message-draft.ts'
import { blankNewChatDraft } from './new-chat-draft.ts'
import {
  loadGroupDrafts,
  loadNewChatDraft,
  loadSavedDrafts,
  saveCaptainDraft,
  SaveDraft,
  savedMessage,
  SaveNewChatDraft,
  saveNewChatDraft,
} from './saved-drafts.ts'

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

const loaded = (entries: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const store = yield* KeyValueStore.KeyValueStore

    yield* Effect.forEach(entries, ([key, value]) => store.set(key, value))

    const drafts = yield* loadSavedDrafts

    return { drafts, keys: yield* store.keys }
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

const entry = (thread: string, value: unknown) =>
  [`harness/drafts/${thread}`, JSON.stringify(value)] as const

test('restores valid drafts and ignores corrupt or unknown entries', async () => {
  const kept = {
    thread: ThreadId.make('thread-kept'),
    message: { text: 'Open @src/app.ts', mentions: [{ start: 5, end: 16, target: file }] },
    submitted: { id: ThreadId.make('thread-kept'), inputId: InputId.make('sent'), text: 'Open' },
  }

  const { drafts } = await loaded([
    entry('thread-kept', { message: kept.message, submitted: kept.submitted, savedAt: 1 }),
    entry('thread-submitted', {
      message: { text: 'Open', mentions: [] },
      submitted: { id: 'thread-submitted', text: 'Open' },
      savedAt: 2,
    }),
    entry('thread-split', {
      message: { text: 'Open @src/app.ts', mentions: [{ start: 4, end: 16, target: file }] },
      savedAt: 3,
    }),
    entry('thread-image', {
      message: {
        text: 'shot.png',
        mentions: [{ start: 0, end: 8, target: { _tag: 'Image', key: 'k' } }],
      },
      savedAt: 4,
    }),
    entry('thread-unknown', {
      message: { text: '@x', mentions: [{ start: 0, end: 2, target: { _tag: 'Link', url: 'x' } }] },
      savedAt: 5,
    }),
    entry('thread-undated', { message: { text: 'No date', mentions: [] } }),
    entry('', { message: { text: 'No thread', mentions: [] }, savedAt: 6 }),
    entry('thread-text', 'thread-text'),
    ['harness/drafts/thread-json', '{not json'],
  ])

  expect(drafts).toEqual([kept])
})

test('restores the 50 most recently saved drafts and removes the older entries', async () => {
  const savedAt = Array.from({ length: 52 }, (_, index) => (index * 19) % 52)

  const { drafts, keys } = await loaded([
    ...savedAt.map((at) =>
      entry(`thread-${at}`, { message: { text: `Draft ${at}`, mentions: [] }, savedAt: at }),
    ),
    ['harness/session', 'kept'],
  ])

  const newest = Array.from({ length: 50 }, (_, index) => index + 2)

  expect([drafts.map(({ thread }) => thread), keys.toSorted()]).toEqual([
    newest.map((at) => `thread-${at}`),
    ['harness/session', ...newest.map((at) => `harness/drafts/thread-${at}`)].toSorted(),
  ])
})

const draftStore = SaveNewChatDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))

const message = (text: string) => ({ text, mentions: [] })

test('replacing saved New chat text with only an image chip removes the stored draft', async () => {
  const image = { key: ImageKey.make('chart'), file: new File([], 'chart.png') }

  const saved = await Effect.gen(function* () {
    yield* saveNewChatDraft({ ...blankNewChatDraft, message: message('Earlier text') }).effect

    const before = yield* loadNewChatDraft

    yield* saveNewChatDraft({
      ...blankNewChatDraft,
      message: {
        text: 'chart.png',
        mentions: [{ start: 0, end: 9, target: ChipTarget.Image(image) }],
      },
      images: [DraftImage.Uploading(image)],
    }).effect

    return [before?.message.text, yield* loadNewChatDraft]
  }).pipe(Effect.provide(draftStore), Effect.runPromise)

  expect(saved).toEqual(['Earlier text', null])
})

const chart = namedImage('chart.png', 'a')

const pastedChart = {
  key: ImageKey.make('pasted'),
  file: new File(['image'], chart.name, { type: chart.mediaType }),
}

test.each([
  ['after its chip moved', [{ start: 13, end: 22 }]],
  ['after plain text replaced its chip', []],
])('restores an image %s from the current message and not from the request', async (_, chips) => {
  const text = 'chart.png or chart.png'
  const settings = { model: 'sol', thinking: 'low', speed: 'standard' }

  const restored = await Effect.gen(function* () {
    yield* saveCaptainDraft({
      ...blankNewChatDraft,
      project: '/app',
      captain: {},
      message: {
        text,
        mentions: chips.map((range) => ({ ...range, target: ChipTarget.Image(pastedChart) })),
      },
      images: [DraftImage.Uploaded({ ...pastedChart, attachment: chart })],
      submitted: {
        ...settings,
        inputId: InputId.make('first'),
        text,
        project: '/app',
        checkout: { _tag: 'Current' },
        attachmentIds: [chart.id],
        mentions: [{ start: 0, end: 9, target: { _tag: 'Image', attachmentId: chart.id } }],
      },
    }).effect

    return yield* loadNewChatDraft
  }).pipe(Effect.provide(draftStore), Effect.runPromise)

  expect(restored?.images).toMatchObject([{ _tag: 'Uploaded', attachment: chart }])

  expect(restored?.message).toMatchObject({
    text,
    mentions: chips.map((range) => ({ ...range, target: { _tag: 'Image', attachment: chart } })),
  })
})

test('an edited captain draft keeps its uploaded images and chips but not its request', async () => {
  const waiting = { key: ImageKey.make('waiting'), file: new File(['image'], 'late.png') }

  const restored = await Effect.gen(function* () {
    yield* saveNewChatDraft({
      ...blankNewChatDraft,
      project: '/app',
      captain: {},
      message: {
        text: 'late.png then chart.png',
        mentions: [
          { start: 0, end: 8, target: ChipTarget.Image(waiting) },
          { start: 14, end: 23, target: ChipTarget.Image(pastedChart) },
        ],
      },
      images: [
        DraftImage.Uploading(waiting),
        DraftImage.Uploaded({ ...pastedChart, attachment: chart }),
      ],
      submitted: {
        inputId: InputId.make('first'),
        text: 'chart.png',
        project: '/app',
        checkout: { _tag: 'Current' },
        model: 'sol',
        thinking: 'low',
        speed: 'standard',
        attachmentIds: [chart.id],
      },
    }).effect

    return yield* loadNewChatDraft
  }).pipe(Effect.provide(draftStore), Effect.runPromise)

  expect(restored).toMatchObject({
    submitted: null,
    images: [{ _tag: 'Uploaded', attachment: chart }],
    message: {
      text: ' then chart.png',
      mentions: [{ start: 6, end: 15, target: { _tag: 'Image', attachment: chart } }],
    },
  })
})

const save = (store: KeyValueStore.KeyValueStore, thread: string, text: string) =>
  SaveDraft.make({ thread: ThreadId.make(thread), message: message(text) }).effect.pipe(
    Effect.provide(
      SaveDraft.layer.pipe(Layer.provide(Layer.succeed(KeyValueStore.KeyValueStore, store))),
    ),
  )

test('keeps a draft that another tab saves while this tab saves a different thread', async () => {
  const restored = await Effect.gen(function* () {
    const shared = yield* KeyValueStore.KeyValueStore
    const otherTabSaved = yield* Deferred.make<void>()

    const slowTab: KeyValueStore.KeyValueStore = {
      ...shared,
      get: (key) => Effect.tap(shared.get(key), () => Deferred.await(otherTabSaved)),
    }

    const slowSave = yield* Effect.forkChild(save(slowTab, 'thread-a', 'Draft A'), {
      startImmediately: true,
    })

    yield* save(shared, 'thread-b', 'Draft B')

    yield* Deferred.succeed(otherTabSaved, undefined)

    yield* Fiber.join(slowSave)

    const both = yield* loadSavedDrafts

    yield* save(shared, 'thread-b', '  ')

    return [both, yield* loadSavedDrafts]
  }).pipe(Effect.provide(KeyValueStore.layerMemory), Effect.runPromise)

  expect(restored.map((drafts) => drafts.map(({ thread }) => thread))).toEqual([
    [ThreadId.make('thread-a'), ThreadId.make('thread-b')],
    [ThreadId.make('thread-a')],
  ])
})

test('restores and clears only the matching project and group while retaining the ordinary draft', async () => {
  const normal = { ...blankNewChatDraft, project: '/app', message: message('Normal') }
  const one = { ...normal, group: 'one', message: message('First') }
  const two = { ...normal, group: 'two', message: message('Second') }
  const other = { ...one, project: '/other', message: message('Other') }

  await Effect.gen(function* () {
    yield* saveNewChatDraft(normal).effect

    yield* saveNewChatDraft(one).effect

    yield* saveNewChatDraft(two).effect

    yield* saveNewChatDraft(other).effect

    expect(yield* loadGroupDrafts).toEqual(expect.arrayContaining([one, two, other]))

    yield* saveNewChatDraft({ ...one, message: message('') }).effect

    const kept = yield* loadGroupDrafts

    expect(kept.map(({ message }) => message.text).toSorted()).toEqual(['Other', 'Second'])
    expect(yield* loadNewChatDraft).toEqual(normal)
  }).pipe(Effect.provide(draftStore), Effect.runPromise)
})

test('restores a group without text whose only choice is a local start', async () => {
  const localStart = {
    ...blankNewChatDraft,
    project: '/app',
    group: 'one',
    message: message(''),
    checkoutPicked: true,
  }

  await Effect.gen(function* () {
    yield* saveNewChatDraft(localStart).effect

    expect(yield* loadGroupDrafts).toEqual([localStart])
  }).pipe(Effect.provide(draftStore), Effect.runPromise)
})

test('keeps the Start from remote choice of a group without text until it is turned off', async () => {
  const blank = { ...blankNewChatDraft, project: '/app', group: 'one', message: message('') }
  const remoteStart = { ...blank, fromRemote: true }

  await Effect.gen(function* () {
    yield* saveNewChatDraft(remoteStart).effect

    expect(yield* loadGroupDrafts).toEqual([remoteStart])

    yield* saveNewChatDraft(blank).effect

    expect(yield* loadGroupDrafts).toEqual([])
  }).pipe(Effect.provide(draftStore), Effect.runPromise)
})
