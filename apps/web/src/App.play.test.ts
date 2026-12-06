import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceAccess, WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'
import { RpcTest } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { AppNoDeps, CancelThreadRun, SendThreadInput } from './App.ts'
import { GetThread } from './queries/GetThread.ts'
import { GetWorkspace } from './queries/GetWorkspace.ts'
import { ThreadWatch, WorkspaceClient } from './workspace/services/WorkspaceClient.ts'

const id = ThreadId.make('mounted-thread')
const answer = 'The work is complete.'

const snapshot: ThreadDetail = {
  id,
  title: 'Check mounted thread',
  project: '/work/harness',
  projectName: 'harness',
  provider: 'Codex',
  status: 'Done',
  lastActivityAt: null,
  sequence: 12,
  runStartedAt: null,
  timeline: [{ _tag: 'Message', sequence: 11, role: 'Assistant', text: answer }],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
}

const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })
const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

const app = (
  markRead: (request: {
    readonly id: ThreadId
    readonly sequence: number
  }) => Effect.Effect<void, WorkspaceError>,
  preview = false,
) => {
  const client = Layer.effect(WorkspaceClient, RpcTest.makeClient(WorkspaceRpc)).pipe(
    Layer.provide(
      WorkspaceRpc.toLayer({
        GetWorkspace: () => Effect.succeed({ threads: [snapshot], preview }),
        GetThread: () => Effect.succeed(snapshot),
        MarkThreadRead: markRead,
        SubmitThreadInput: unavailable,
        CancelThreadRun: unavailable,
        GetNewChat: unavailable,
        BrowseFolders: unavailable,
        AddProject: unavailable,
        GetProjectCheckout: unavailable,
        CreateThread: unavailable,
      }),
    ),
    Layer.provide(Layer.succeed(WorkspaceAccess, (next) => next)),
  )

  const stream = Layer.succeed(ThreadWatch, () =>
    Stream.succeed(snapshot).pipe(Stream.concat(Stream.never)),
  )

  return AppNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetWorkspace.layer,
        GetThread.layer.pipe(Layer.provide(stream)),
        SendThreadInput.layer,
        CancelThreadRun.layer,
      ).pipe(Layer.provideMerge(client)),
    ),
  )
}

const host = Layer.effect(
  TestHost.TestHost,
  Effect.map(TestHost.TestHost, (service) => ({
    ...service,
    host: { ...service.host, runsMounts: true },
  })),
).pipe(
  Layer.provideMerge(TestHost.layer()),
  Layer.provideMerge(TestClock.layer()),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))),
      ),
    ),
  ),
)

test('shows saved work while acknowledging it is still pending', async () => {
  const received = Deferred.makeUnsafe<{ readonly id: ThreadId; readonly sequence: number }>()
  const release = Deferred.makeUnsafe<void>()

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app((request) =>
        Deferred.succeed(received, request).pipe(Effect.andThen(Deferred.await(release))),
      ),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    expect(yield* Deferred.await(received)).toEqual({ id, sequence: 12 })

    yield* Deferred.succeed(release, undefined)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('retries a transient read acknowledgement without another snapshot', async () => {
  const attempts: Array<number> = []

  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(
      app(({ sequence }) =>
        Effect.suspend(() => {
          attempts.push(sequence)

          return attempts.length === 1 ? unavailable() : Effect.void
        }),
      ),
      { selected: id },
    )

    yield* play.expect(transcript).toHaveText(answer)

    expect(attempts).toEqual([12])

    yield* TestClock.adjust('1 second')

    yield* play.expect(transcript).toHaveText(answer)

    expect(attempts).toEqual([12, 12])
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})

test('keeps the preview conversation visible after the new chat shortcut', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(app(unavailable, true), { selected: id })

    yield* play.expect(transcript).toHaveText(answer)

    yield* play.press('n', { ctrl: true })

    yield* play.expect(transcript).toHaveText(answer)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})
