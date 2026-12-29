import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadPart } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay, HtmlScene } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App, AppNoDeps, RailWidth } from './App.ts'
import { button } from './projects/components/project-dialog-play.test-utils.ts'
import {
  interruptibleWatch,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { WorkspaceWatch, workspaceWatches } from './workspace/services/WorkspaceClient.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'

const detail = (name: string, sequence: number, text: string): ThreadDetail => ({
  ...threadDetail({
    id: ThreadId.make(name),
    title: name,
    project: '/project',
    projectName: 'project',
    status: 'Done',
    provider: 'Codex',
    lastActivityAt: null,
  }),
  sequence,
  timeline: [{ _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null }],
})

const first = detail('First thread', 5, 'First answer')
const second = detail('Second thread', 7, 'Second answer')
const cold = detail('Cold thread', 3, 'Unopened')
const workspace = { preview: false, threads: [first, second, cold] }
const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })
const send = button('Send message')
const waiting = HtmlLocator.role('status', { name: 'Pending user message' })
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetThread',
  'GetProviderUsage',
  'GetNewChat',
  'SubmitThreadInput',
)

const host = Layer.effect(
  TestHost.TestHost,
  Effect.map(TestHost.TestHost, (service) => ({
    ...service,
    host: { ...service.host, runsMounts: true },
  })),
).pipe(Layer.provideMerge(TestHost.layer()), Layer.provideMerge(TestClock.layer()))

const mount = Effect.gen(function* () {
  const frames = yield* Queue.unbounded<ThreadDetail>()
  const parts = yield* Queue.unbounded<ThreadPart | null>()
  const rows = yield* Queue.unbounded<typeof WatchedWorkspace.Type, WorkspaceError>()
  const released = yield* Deferred.make<void>()
  const read: Array<{ readonly id: ThreadId; readonly sequence: number }> = []
  const submitted: Array<string> = []
  const preview = yield* Deferred.make<ThreadDetail>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: (request) =>
          Effect.sync(() => {
            read.push(request)
          }),
        GetThread: () => Deferred.await(preview),
        SubmitThreadInput: ({ inputId, text }) =>
          Effect.sync(() => {
            submitted.push(text)

            return inputId
          }),
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(Stream.never, (id) => {
      if (id === first.id) {
        return Stream.fromQueue(frames).pipe(Stream.ensuring(Deferred.succeed(released, undefined)))
      }

      return id === second.id
        ? Stream.succeed(second).pipe(Stream.concat(Stream.never))
        : interruptibleWatch(parts)
    }),
    { token: () => undefined, lock: () => undefined },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        watches,
        Layer.succeed(WorkspaceWatch, Stream.fromQueue(rows)),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  yield* Queue.offer(rows, workspace)

  yield* Queue.offer(frames, first)

  const play = yield* HtmlPlay.make(app, { selected: first.id })

  yield* play.expect(transcript).toHaveText('First answer')

  return { play, frames, parts, rows, released, read, submitted, preview }
})

test('reopens only the selected transcript after its watch closes and preserves the offline edit', async () => {
  await Effect.gen(function* () {
    const { play, frames, rows, released, read } = yield* mount

    yield* play.fire(draft, 'field-change', {
      detail: {
        _tag: 'Edited',
        message: { text: 'draft one', mentions: [] },
        caret: null,
      },
    })

    yield* play.click(button(second.title))

    yield* play.expect(transcript).toHaveText('Second answer')

    yield* Queue.offer(frames, detail(first.title, 6, 'Last received'))

    yield* TestClock.adjust('16 seconds')

    expect(yield* Deferred.isDone(released)).toBe(true)

    yield* Queue.offer(rows, { ...workspace, reconnecting: true })

    yield* play.click(button(cold.title))

    yield* play.expect(transcript).toHaveCount(0)

    yield* play.click(button(first.title))

    yield* play.expect(transcript).toHaveText('Last received')

    yield* play.expect(send).toBeDisabled()

    expect(play.root.model()?.drafts[first.id]?.message.text).toBe('draft one')

    yield* play.fire(draft, 'field-change', {
      detail: {
        _tag: 'Edited',
        message: { text: 'offline edit', mentions: [] },
        caret: null,
      },
    })

    yield* Queue.offer(rows, workspace)

    yield* Queue.offer(frames, second)

    yield* play.expect(transcript).toHaveText('Last received')

    expect(read).toEqual([
      { id: first.id, sequence: 5 },
      { id: second.id, sequence: 7 },
    ])

    yield* Queue.offer(frames, detail(first.title, 2, 'Restored answer'))

    yield* play.expect(transcript).toHaveText('Restored answer')

    expect(read.at(-1)).toEqual({ id: first.id, sequence: 2 })

    yield* Queue.offer(frames, detail(first.title, 1, 'Stale answer'))

    yield* play.expect(transcript).toHaveText('Restored answer')

    yield* Queue.offer(frames, detail(first.title, 3, 'Fresh answer'))

    yield* play.expect(transcript).toHaveText('Fresh answer')

    yield* play.expect(send).toBeDisabled(false)

    expect(play.root.model()?.drafts[first.id]?.message.text).toBe('offline edit')
    expect(read.at(-1)).toEqual({ id: first.id, sequence: 3 })
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('does not lend a retained live conversation to a preview with the same id', async () => {
  await Effect.gen(function* () {
    const { play, rows, preview } = yield* mount

    yield* play.click(button(second.title))

    yield* Queue.offer(rows, { ...workspace, preview: true })

    yield* play.click(button(first.title))

    yield* play.expect(transcript).toHaveCount(0)

    yield* Deferred.succeed(preview, detail(first.title, 1, 'Preview answer'))

    yield* play.expect(transcript).toHaveText('Preview answer')

    yield* Queue.offer(rows, workspace)

    yield* play.expect(transcript).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('returning from a still loading selection does not revive an expired live result', async () => {
  await Effect.gen(function* () {
    const { play, rows, read } = yield* mount

    yield* Queue.offer(rows, { ...workspace, reconnecting: true })

    yield* play.click(button(cold.title))

    yield* play.expect(transcript).toHaveCount(0)

    yield* TestClock.adjust('16 seconds')

    yield* play.click(button(first.title))

    yield* play.expect(transcript).toHaveText('First answer')

    expect(read).toEqual([{ id: first.id, sequence: 5 }])

    yield* Queue.offer(rows, workspace)

    yield* play.expect(transcript).toHaveText('First answer')

    expect(read).toEqual([{ id: first.id, sequence: 5 }])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('removes a retained transcript when the workspace refuses access', async () => {
  await Effect.gen(function* () {
    const { play, rows } = yield* mount

    yield* play.click(button(second.title))

    yield* TestClock.adjust('16 seconds')

    yield* play.click(button(first.title))

    yield* play.expect(transcript).toHaveText('First answer')

    yield* Queue.fail(rows, new WorkspaceError({ reason: 'Unauthorized' }))

    yield* play.expect(transcript).toHaveCount(0)

    yield* play.expect(draft).toHaveCount(0)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

const asked = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'User', text, sentAt: null }) as const

const answered = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null, final: true }) as const

const noted = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null }) as const

const longThread = (answer: string): ThreadDetail => ({
  ...cold,
  sequence: 5,
  timeline: [
    asked(1, 'Only question'),
    noted(2, 'First note'),
    noted(3, 'Second note'),
    noted(4, 'Cut note'),
    answered(5, answer),
  ],
})

const partsOf = (thread: ThreadDetail) => {
  const text = JSON.stringify(thread)

  return {
    latest: { _tag: 'Latest', thread: { ...thread, timeline: thread.timeline.slice(3) } },
    start: { _tag: 'Part', text: text.slice(0, 200), last: false },
    end: { _tag: 'Part', text: text.slice(200), last: true },
  } as const
}

const typed = (text: string) => ({
  detail: { _tag: 'Edited', message: { text, mentions: [] }, caret: null },
})

test('a slow opening shows only whole runs, read only, until the conversation arrives', async () => {
  await Effect.gen(function* () {
    const { play, parts, read } = yield* mount
    const dropped = partsOf(longThread('Answer before the drop'))
    const resent = partsOf(longThread('Answer after the drop'))

    yield* play.click(button(cold.title))

    yield* Queue.offer(parts, dropped.latest)

    yield* play.expect(transcript).toHaveCount(0)

    yield* TestClock.adjust('300 millis')

    yield* play.expect(transcript).toHaveText('Answer before the drop')

    yield* play.expect(send).toBeDisabled()

    yield* play.fire(draft, 'field-change', typed('Written early'))

    yield* Queue.offer(parts, dropped.start)

    yield* Queue.offer(parts, null)

    yield* play.expect(transcript).toHaveText('Answer before the drop')

    yield* TestClock.adjust('400 millis')

    yield* Queue.offer(parts, resent.latest)

    yield* play.expect(transcript).toHaveText('Answer before the drop')

    yield* TestClock.adjust('300 millis')

    yield* play.expect(transcript).toHaveText('Answer after the drop')

    yield* Queue.offer(parts, resent.start)

    yield* play.expect(send).toBeDisabled()

    expect(read.some(({ id }) => id === cold.id)).toBe(false)

    yield* Queue.offer(parts, resent.end)

    yield* play.expect(transcript).toHaveText(/^Only question.*Answer after the drop$/u)

    yield* play.expect(send).toBeDisabled(false)

    expect(play.root.model()?.drafts[cold.id]?.message.text).toBe('Written early')
    expect(read.at(-1)).toEqual({ id: cold.id, sequence: 5 })
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('a retry without latest entries clears the early view of the earlier attempt', async () => {
  await Effect.gen(function* () {
    const { play, parts } = yield* mount
    const dropped = partsOf(longThread('Answer before the drop'))
    const resent = partsOf(longThread('Answer after the drop'))

    yield* play.click(button(cold.title))

    yield* Queue.offer(parts, dropped.latest)

    yield* TestClock.adjust('300 millis')

    yield* Queue.offer(parts, null)

    yield* TestClock.adjust('400 millis')

    yield* play.expect(transcript).toHaveText('Answer before the drop')

    yield* Queue.offer(parts, resent.start)

    yield* play.expect(transcript).toHaveText('Answer before the drop')

    yield* TestClock.adjust('300 millis')

    yield* play.expect(transcript).toHaveCount(0)

    yield* Queue.offer(parts, resent.end)

    yield* play.expect(transcript).toHaveText(/Answer after the drop$/u)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('a message held offline is sent once after drops between the parts of the thread', async () => {
  await Effect.gen(function* () {
    const { play, parts, rows, submitted } = yield* mount
    const { latest, start, end } = partsOf(longThread('Latest answer'))

    yield* play.click(button(cold.title))

    yield* Queue.offerAll(parts, [latest, start, end])

    yield* play.expect(transcript).toHaveText(/^Only question/u)

    yield* play.fire(draft, 'field-change', typed('Send me later'))

    yield* Queue.offer(rows, { ...workspace, reconnecting: true })

    yield* play.click(send)

    yield* play.expect(waiting).toHaveText(/Send me later/u)

    yield* Queue.offer(parts, null)

    yield* Queue.offer(rows, { ...workspace, reconnectGeneration: 1 })

    yield* play.expect(transcript).toHaveText(/^Only question/u)

    yield* TestClock.adjust('400 millis')

    yield* Queue.offerAll(parts, [latest, start, null])

    yield* play.expect(waiting).toHaveText(/Send me later/u)

    yield* play.expect(transcript).toHaveText(/^Only question/u)

    expect(submitted).toEqual([])

    yield* TestClock.adjust('800 millis')

    yield* Queue.offerAll(parts, [latest, start, end])

    yield* play.expect(send).toBeDisabled()

    yield* TestClock.adjust('1 second')

    expect(submitted).toEqual(['Send me later'])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('the early view leaves out the pending copy of a message it already holds', () => {
  const inputId = InputId.make('sent-before-reload')
  const message = { text: 'Sent before', mentions: [] }

  const opened = {
    ...cold,
    sequence: 5,
    timeline: [
      asked(3, 'Earlier question'),
      answered(4, 'Earlier answer'),
      { ...asked(5, message.text), inputId },
    ],
  }

  const view = HtmlScene.start(AppNoDeps, {
    selected: cold.id,
    initialDrafts: [
      {
        thread: cold.id,
        message,
        submitted: { id: cold.id, inputId, ...message },
        pending: true,
      },
    ],
  })
    .mounted(RailWidth)
    .loaded('workspace', workspace)

  view.expect(waiting).toHaveText(/Sent before/u)

  view
    .loaded('recentThread', { ...opened, incomplete: true })
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)

  view.expect(transcript).toHaveText(/Earlier answer.*Sent before$/u)

  view.expect(waiting).toHaveCount(0)

  view.loaded('thread', opened)

  view.expect(waiting).toHaveCount(0)
})
