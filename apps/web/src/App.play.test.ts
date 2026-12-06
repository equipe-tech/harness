import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceAccess, WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Stream } from 'effect'
import type { HttpClientError } from 'effect/http'
import { HttpClient, HttpClientResponse, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { RpcGroup, RpcSerialization, RpcServer } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

import { App } from './App.ts'
import { ThreadWatch } from './workspace/services/WorkspaceClient.ts'

const id = ThreadId.make('mounted-thread')
const answer = 'The work is complete.'
const settings = { model: 'gpt-6.2-sol', thinking: 'medium', speed: 'standard' }

const snapshot: ThreadDetail = {
  ...settings,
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
}

const workspaceReads = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'GetWorkspace' || rpc._tag === 'GetThread' || rpc._tag === 'MarkThreadRead',
  ),
)

const transcript = HtmlLocator.role('region', { name: 'Conversation timeline' })
const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

const app = (
  markRead: (request: {
    readonly id: ThreadId
    readonly sequence: number
  }) => Effect.Effect<void, WorkspaceError>,
  preview = false,
) => {
  const client = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(RpcServer.toHttpEffect(workspaceReads), (serve) =>
      HttpClient.makeWith<
        HttpClientError.HttpClientError,
        never,
        HttpClientError.HttpClientError,
        never
      >(
        Effect.flatMap((request) =>
          serve.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromClientRequest(request),
            ),
            Effect.map((response) =>
              HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response)),
            ),
            Effect.scoped,
          ),
        ),
        Effect.succeed,
      ),
    ),
  ).pipe(
    Layer.provide([
      workspaceReads.toLayer({
        GetWorkspace: () => Effect.succeed({ threads: [snapshot], preview }),
        GetThread: () => Effect.succeed(snapshot),
        MarkThreadRead: markRead,
      }),
      Layer.succeed(WorkspaceAccess, (next) => next),
      RpcSerialization.layerJson,
    ]),
  )

  const stream = Layer.succeed(ThreadWatch, () =>
    Stream.succeed(snapshot).pipe(Stream.concat(Stream.never)),
  )

  return App.pipe(Component.provide(Layer.merge(client, stream)))
}

const host = Layer.effect(
  TestHost.TestHost,
  Effect.map(TestHost.TestHost, (service) => ({
    ...service,
    host: { ...service.host, runsMounts: true },
  })),
).pipe(Layer.provideMerge(TestHost.layer()), Layer.provideMerge(TestClock.layer()))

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
