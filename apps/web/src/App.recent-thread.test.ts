import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { button } from './projects/components/project-dialog-play.test-utils.ts'
import { workspaceHttp, workspaceProtocol } from './workspace-rpc.test-utils.ts'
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
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'MarkThreadRead' ||
      rpc._tag === 'GetThread' ||
      rpc._tag === 'GetProviderUsage' ||
      rpc._tag === 'GetNewChat',
  ),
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
  const rows = yield* Queue.unbounded<typeof WatchedWorkspace.Type, WorkspaceError>()
  const released = yield* Deferred.make<void>()
  const read: Array<{ readonly id: ThreadId; readonly sequence: number }> = []
  const preview = yield* Deferred.make<ThreadDetail>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: (request) =>
          Effect.sync(() => {
            read.push(request)
          }),
        GetThread: () => Deferred.await(preview),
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
        : Stream.never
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

  return { play, frames, rows, released, read, preview }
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
