import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId } from '@harness/contracts/room'
import type { RoomPage, RoomPost, RoomPostId } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { mountRoom, roomProps, runRoom } from './App.room-questions.fixture.ts'
import { AppNoDeps } from './App.ts'
import {
  apiMember,
  openPage,
  postedMessage,
  releaseRoom,
  roomId,
  roomStory,
  roomWorkspace,
} from './room-posts.fixture.ts'
import { shownRow } from './workspace/components/ComposerDrawer.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { CheckRoomPost, PostToRoom } from './workspace/room-commands.ts'
import { withAcceptedPosts } from './workspace/room-log-rows.ts'
import { roomDrawer } from './workspace/room-mentions.ts'
import { loadRoomDrafts, SavedRoomDraft, SaveRoomDraft } from './workspace/saved-room-drafts.ts'

const key = '["/work","release"]'
const { post, next, target, message, request, receipt, echoed, previous, page } = postedMessage
const text = (value: string) => ({ text: value, mentions: [] })

const edit = (value: MessageDraft, base: RoomPostId | null = null) =>
  AppMessage.EditedRoomDraft({ key, message: value, caret: null, base })

const submit = AppMessage.SubmittedRoomPost({ key, post })
const echo = AppMessage.EchoedRoomPost({ key, post })
const retry = AppMessage.RetriedRoomPost({ key, post })
const reopen = AppMessage.ReopenedRoomPost({ key, post })
const discard = AppMessage.DiscardedRoomPost({ key, post })
const flush = AppMessage.RequestedDraftFlush()
const saved = Component.noop

const submitted = () => roomStory().loaded('room', openPage(page)).send(edit(message)).send(submit)
const sent = () => submitted().resolve(SaveRoomDraft, saved).expectExact(PostToRoom)

test('an echo and receipt in either order settle once without replacing the next draft or delivery', () => {
  const initial = { key, message: text('Next'), outgoing: { request, since: 5, message } }

  Story.explore(
    AppNoDeps,
    { selected: null, initialRoomDrafts: [initial] },
    {
      messages: [echo, AppMessage.AcceptedRoomPost({ key, post: receipt })],
      commands: [[SaveRoomDraft, { success: [saved] }]],
      depth: 3,
      transition: ({ after }) => {
        expect(after.rooms.drafts[key]).toMatchObject({ message: text('Next'), outgoing: null })

        expect(
          withAcceptedPosts({ ...page, posts: [echoed], total: 6 }, after.rooms.accepted[key]),
        ).toEqual([echoed])
      },
    },
  )

  const story = sent()
    .keepPending(PostToRoom)
    .send(edit(text('Next'), post))
    .resolve(PostToRoom, receipt)
    .resolve(SaveRoomDraft, saved)
    .send(echo)
    .expectNone()

  expect(story.model.rooms.drafts[key]).toMatchObject({ message: text('Next'), outgoing: null })
  expect(story.model.rooms.accepted[key]).toEqual([{ ...receipt, room: roomId }])

  story
    .send(AppMessage.SubmittedRoomPost({ key, post: next }))
    .resolve(SaveRoomDraft, saved)
    .keepPending(PostToRoom)
    .send(
      AppMessage.RejectedRoomPost({ key, post, reason: new WorkspaceError({ reason: 'Busy' }) }),
    )

  expect(story.model.rooms.drafts[key]?.outgoing).toMatchObject({
    request: { post: next },
    since: 5,
    status: 'Sending',
  })

  story
    .resolve(PostToRoom, { ...receipt, id: next, sequence: 7 })
    .resolve(SaveRoomDraft, saved)
    .send(AppMessage.CaughtUpRoom({ key, room: roomId, total: 6 }))

  expect(story.model.rooms.accepted[key]?.map(({ id }) => id)).toEqual([next])

  story.send(AppMessage.CaughtUpRoom({ key, room: null, total: null }))

  expect(story.model.rooms.accepted[key]).toBeUndefined()
})

test('a held receipt ahead of the stream never enters a replacement room', () => {
  const story = sent().resolve(PostToRoom, receipt)
  const accepted = story.model.rooms.accepted[key]
  const fresh = { room: RoomId.make('fresh'), posts: [], total: 0, hasOlder: false }

  expect(withAcceptedPosts(page, accepted).map(({ id }) => id)).toEqual([previous.id, post])
  expect(withAcceptedPosts(fresh, accepted)).toEqual([])
})

test('retry keeps identity, edit preserves both drafts and chips under a new ID, resend repeats only the saved post', () => {
  const rejected = new RoomError({ reason: 'NotMember', threads: [apiMember.id] })
  const story = sent().fail(PostToRoom, rejected).send(retry).expectExact(PostToRoom)

  expect(story.pending[0]?.command.args).toEqual(request)

  story
    .fail(PostToRoom, rejected)
    .send(edit(message, post))
    .send(reopen)
    .resolve(SaveRoomDraft, saved)
    .send(AppMessage.SubmittedRoomPost({ key, post: next }))
    .resolve(SaveRoomDraft, saved)
    .expectExact(PostToRoom)

  expect(story.pending[0]?.command.args).toEqual({
    ...releaseRoom,
    room: roomId,
    post: 'second',
    text: '@API done\n@API done',
    mentions: [
      { start: 0, end: 4, target },
      { start: 10, end: 14, target },
    ],
  })

  const partial: RoomPost = {
    ...receipt,
    deliveries: [{ thread: apiMember.id, state: 'Question' }],
  }

  const resend = roomStory()
    .loaded('room', openPage({ ...page, posts: [partial], total: 6 }))
    .send(AppMessage.ResentRoomPost({ key, post }))
    .expectExact(PostToRoom)

  expect(resend.pending[0]?.command.args).toEqual({ ...request, resend: true })

  resend
    .keepPending(PostToRoom)
    .send(AppMessage.SettledRoomResend({ key, room: roomId, post: next, error: null }))

  expect(resend.model.rooms.resending).toBe(post)

  resend.resolve(PostToRoom, receipt)

  expect(resend.model.rooms.resending).toBeNull()
  expect(resend.model.rooms.accepted).toEqual({})
})

const busy = new WorkspaceError({ reason: 'Busy' })

const unconfirmed = (reason: 'Unavailable' | 'Busy') =>
  sent()
    .fail(PostToRoom, new WorkspaceError({ reason }))
    .expectExact(CheckRoomPost)
    .keepPending(CheckRoomPost)
    .send(reopen)
    .send(discard)
    .expectExact(CheckRoomPost)

test('an unavailable reply is checked once and a matching page accepts without another send', () => {
  const story = unconfirmed('Unavailable')

  expect(story.model.rooms.drafts[key]?.outgoing).toMatchObject({
    status: 'Failed',
    unconfirmed: true,
  })

  expect(story.pending[0]?.command.args).toEqual(releaseRoom)

  story
    .resolve(CheckRoomPost, { room: roomId, posts: [echoed], total: 6, hasOlder: true })
    .resolve(SaveRoomDraft, saved)
    .expectNone()

  expect(story.model.rooms.drafts[key]?.outgoing).toBeNull()
  expect(story.model.rooms.accepted[key]).toEqual([{ ...echoed, room: roomId }])
})

test('only proof of absence unlocks editing or discarding an unconfirmed post', () => {
  const afterGap: RoomPage = {
    room: roomId,
    posts: [{ ...previous, sequence: 7 }],
    total: 7,
    hasOlder: true,
  }

  const reached: RoomPage = {
    room: roomId,
    posts: [{ ...previous, sequence: 6 }],
    total: 6,
    hasOlder: true,
  }

  const reset: RoomPage = { room: roomId, posts: [], total: 0, hasOlder: false }

  const check = (answer: RoomPage) =>
    unconfirmed('Busy').resolve(CheckRoomPost, answer).expectNone()

  expect(check(reached).send(reopen).model.rooms.drafts[key]?.message).toEqual(message)
  expect(check(reset).send(discard).model.rooms.drafts[key]?.outgoing).toBeNull()

  const gap = check(afterGap).send(discard).send(reopen).expectNone()

  expect(gap.model.rooms.drafts[key]?.outgoing?.unconfirmed).toBe(true)

  gap.send(AppMessage.MissedRoomPost({ key, post })).send(discard)

  expect(gap.model.rooms.drafts[key]?.outgoing).toBeNull()

  const failed = unconfirmed('Busy').fail(CheckRoomPost, busy).send(reopen).expectNone()

  expect(failed.model.rooms.drafts[key]?.outgoing?.unconfirmed).toBe(true)

  failed
    .send(retry)
    .fail(PostToRoom, new WorkspaceError({ reason: 'InvalidInput' }))
    .send(reopen)

  expect(failed.model.rooms.drafts[key]?.message).toEqual(message)
})

const store = SaveRoomDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))

const writePending = (story: ReturnType<typeof roomStory>) =>
  SaveRoomDraft.make(
    Schema.decodeUnknownSync(SavedRoomDraft)(
      story.pending.find(({ command }) => command.name === SaveRoomDraft.key)?.command.args,
    ),
  ).effect

test('after reload, each room keeps its own chips, and an echo clears only the outgoing post', async () => {
  const first = sent()
    .keepPending(PostToRoom)
    .send(edit({ ...message, text: '@API next' }, post))

  first.subscription(
    first.subscriptions.find((name) => name.startsWith('draft-save')) ?? '',
    AppMessage.ElapsedDraftSaveDelay(),
  )

  const other = {
    key: '["/work","test"]',
    message: {
      text: '@Other ready',
      mentions: [
        { start: 0, end: 6, target: ChipTarget.Thread({ thread: ThreadId.make('other') }) },
      ],
    },
    outgoing: null,
  }

  const drafts = await Effect.gen(function* () {
    yield* SaveRoomDraft.make(other).effect

    yield* writePending(first)

    return yield* loadRoomDrafts
  }).pipe(Effect.provide(store), Effect.runPromise)

  const restored = roomStory(drafts)

  expect(restored.model.rooms.drafts[key]).toMatchObject({
    message: { ...message, text: '@API next' },
    outgoing: { request, since: 5, status: 'Failed', unconfirmed: true },
  })

  expect(restored.model.rooms.drafts[other.key]?.message).toEqual(other.message)

  await runRoom(
    Effect.gen(function* () {
      const { play } = yield* mountRoom({
        ...roomProps(threadDetail(apiMember), []),
        workspace: roomWorkspace,
        initial: restored.model,
        watched: openPage({ room: roomId, posts: [echoed], total: 6, hasOlder: true }),
      })

      expect(play.root.model()?.rooms.drafts[key]).toMatchObject({
        message: { ...message, text: '@API next' },
        outgoing: null,
      })

      expect(play.root.model()?.rooms.drafts[other.key]?.message).toEqual(other.message)
    }),
  )

  restored
    .loaded('room', openPage({ room: roomId, posts: [echoed], total: 6, hasOlder: true }))
    .send(echo)
    .resolve(SaveRoomDraft, saved)
    .expectNone()

  expect(restored.model.rooms.drafts[key]).toMatchObject({
    message: { text: '@API next' },
    outgoing: null,
  })
})

test('desktop close reports a refused outgoing save, still sends once, and waits for cleanup', () => {
  submitted()
    .keepPending(SaveRoomDraft)
    .send(flush)
    .fail(SaveRoomDraft, 'Unsaved')
    .emitted({ _tag: 'FlushedDrafts', saved: false })
    .expectExact(PostToRoom)
    .resolve(PostToRoom, receipt)
    .keepPending(SaveRoomDraft)
    .send(flush)
    .resolve(SaveRoomDraft, saved)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectNone()
})

test('typing before the reset paints persists only the next text and ignores a caret in the old prefix', async () => {
  const story = roomStory()
    .send(edit(text('Hi')))
    .send(submit)
    .keepPending(SaveRoomDraft)
    .send(edit(text('HiNext')))
    .resolve(SaveRoomDraft, saved)
    .keepPending(PostToRoom)
    .send(flush)

  expect(story.model.rooms.drafts[key]?.message).toEqual(text('Next'))

  const loaded = await writePending(story).pipe(
    Effect.andThen(loadRoomDrafts),
    Effect.provide(store),
    Effect.runPromise,
  )

  expect(loaded[0]?.message).toEqual(text('Next'))

  const caret = roomStory()
    .send(edit(text('Hi')))
    .send(submit)
    .keepPending(SaveRoomDraft)
    .send(edit(text('Hi @API xyz')))
    .send(AppMessage.MovedRoomCaret({ key, base: null, caret: { start: 2, end: 2 } }))

  expect(caret.model.rooms.drafts[key]).toMatchObject({
    message: text(' @API xyz'),
    trigger: { _tag: 'Closed' },
  })
})

test('a 51st room evicts the oldest saved draft and an empty edit deletes only its own record', async () => {
  await Effect.gen(function* () {
    const storage = yield* KeyValueStore.KeyValueStore
    const prefix = 'harness/room-drafts/'

    yield* Effect.forEach(
      Array.from({ length: 50 }, (_, i) => 50 - i),
      (savedAt) =>
        storage.set(
          prefix + `["/work","${savedAt}"]`,
          JSON.stringify({
            savedAt,
            message: text('Earlier'),
            outgoing: null,
          }),
        ),
    )

    yield* SaveRoomDraft.make({ key, message, outgoing: null }).effect

    const keys = yield* storage.keys

    expect(keys).not.toContain(prefix + '["/work","1"]')
    expect(keys).toContain(prefix + key)
    expect(keys).toHaveLength(50)

    yield* SaveRoomDraft.make({ key, message: text(''), outgoing: null }).effect

    const kept = yield* loadRoomDrafts

    expect(kept.map((draft) => draft.key)).not.toContain(key)
    expect(kept).toHaveLength(49)
  }).pipe(Effect.provide(store), Effect.runPromise)
})

test('close drains an edit made while an earlier room write is pending, even on failure', () => {
  const story = roomStory()
    .send(edit(message))
    .send(flush)
    .keepPending(SaveRoomDraft)
    .send(edit(text('Last edit')))
    .fail(SaveRoomDraft, 'Unsaved')
    .expectExact(SaveRoomDraft)

  expect(story.pending[0]?.command.args).toEqual({
    key,
    message: text('Last edit'),
    outgoing: null,
  })

  story.resolve(SaveRoomDraft, saved).emitted({ _tag: 'FlushedDrafts', saved: true })
})

test('an echo before storage settles cannot replay the post or block desktop close', () => {
  submitted()
    .keepPending(SaveRoomDraft)
    .send(echo)
    .keepPending(SaveRoomDraft)
    .send(flush)
    .resolve(SaveRoomDraft, saved)
    .resolve(SaveRoomDraft, saved)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectNone()
})

test('picking rechecks the visible member and keeps a departed chip through later edits', () => {
  const story = roomStory().send(
    AppMessage.EditedRoomDraft({
      key,
      base: null,
      message: text('@'),
      caret: { start: 1, end: 1 },
    }),
  )

  const draft = story.model.rooms.drafts[key]
  const drawer = draft && roomDrawer(key, draft, roomWorkspace.threads.slice(0, 3))

  expect(drawer?.rows.map(({ label }) => label)).toEqual(['API', 'Web'])

  const enter = AppMessage.EnteredRoomDraft({ key, post, shown: shownRow(drawer) })

  const left = {
    ...roomWorkspace,
    threads: [
      { ...apiMember, group: { id: 'test', name: 'Test' } },
      ...roomWorkspace.threads.slice(1),
    ],
  }

  story.loaded('workspace', left).send(enter).expectNone()

  expect(story.model.rooms.drafts[key]?.message).toEqual(text('@'))

  story.loaded('workspace', roomWorkspace).send(enter)

  expect(story.model.rooms.drafts[key]?.message).toEqual({ ...message, text: '@API ' })

  story.loaded('workspace', left).send(edit(message)).send(submit).expectNone()

  expect(story.model.rooms.drafts[key]?.message).toEqual(message)

  story.loaded('workspace', roomWorkspace).send(submit).expectExact(SaveRoomDraft)
})

test('offline editing restarts the save delay, but locked or stale room events do not replace the draft', () => {
  const story = roomStory()
    .loaded('room', { ...openPage(page), reconnecting: true })
    .send(edit(text('Initial')))

  const delay = story.subscriptions.find((name) => name.startsWith('draft-save')) ?? ''

  expect(delay).not.toBe('')

  story.send(edit(message)).send(submit).expectNone()

  expect(story.subscriptions).not.toContain(delay)

  story
    .loaded('room', { ...openPage(page), settings: { collaboration: false } })
    .send(edit(text('Blocked')))
    .send(submit)
    .expectNone()
    .loaded('room', openPage(page))
    .send({ ...edit(text('Other')), key: '["/work","test"]' })
    .send(submit)
    .expectExact(SaveRoomDraft)

  expect(story.model.rooms.drafts[key]?.outgoing?.request).toEqual(request)
  expect(story.model.rooms.drafts['["/work","test"]']).toBeUndefined()
})
