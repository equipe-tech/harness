import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { PullRequestBadge, ThreadEnvironment } from '@harness/contracts/pull-request'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcGroup } from 'effect/rpc'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol } from './workspace-rpc.test-utils.ts'
import { environment, linked } from './workspace/pull-request.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { PullRequestWatch, workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const id = ThreadId.make('alpha')

const detail = threadDetail({
  id,
  title: 'Ship the parser',
  project: '/work/app',
  projectName: 'app',
  status: 'Idle',
  provider: 'Codex',
  lastActivityAt: null,
})

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'MarkThreadRead' || rpc._tag === 'GetProviderUsage' || rpc._tag === 'GetNewChat',
  ),
)

const host = TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))
const live = <A>(value: A) => Stream.succeed(value).pipe(Stream.concat(Stream.never))
const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const fixChecks = Locator.inside(panel, HtmlLocator.role('button', { name: 'Fix checks' }))

const badge: PullRequestBadge = {
  id,
  number: 236,
  state: 'Open' as const,
  checks: 'Failing' as const,
  attention: null,
  review: 'None',
  merge: 'Clean',
  failing: 0,
  running: 0,
  passed: 0,
  blocker: null,
  stale: false,
  others: 0,
}

const mount = Effect.gen(function* () {
  const environments = yield* Queue.unbounded<ThreadEnvironment>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(live({ preview: false, threads: [detail] }), () => live(detail)),
    { token: () => undefined, lock: () => undefined },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        watches,
        Layer.succeed(PullRequestWatch, {
          badges: live([badge]),
          environment: () => Stream.fromQueue(environments),
        }),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: id })

  return { play, environments }
})

test('holds checkout actions of a reopened panel until its new watch answers', async () => {
  await Effect.gen(function* () {
    const { play, environments } = yield* mount
    const failing = environment({ pullRequests: [linked({ checks: 'Failing' })] })
    const open = HtmlLocator.role('button', { name: /^Open environment/u })

    yield* play.click(open)

    yield* Queue.offer(environments, failing)

    yield* play.expect(fixChecks).toBeDisabled(false)

    yield* play.click(HtmlLocator.role('button', { name: 'Close the environment panel' }))

    yield* play.click(open)

    yield* play.expect(Locator.inside(panel, Locator.text('Layer 236'))).toExist()

    yield* play.expect(fixChecks).toBeDisabled()

    yield* Queue.offer(environments, failing)

    yield* play.expect(fixChecks).toBeDisabled(false)

    expect(play.root.model()?.pullRequests.snapshot?.current).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})
