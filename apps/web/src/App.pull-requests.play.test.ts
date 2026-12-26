import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadEnvironment } from '@harness/contracts/pull-request'
import type { DiffFiles } from '@harness/contracts/pull-request-detail'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { badge, environment, linked } from './workspace/pull-request.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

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

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetProviderUsage',
  'GetNewChat',
  'GetCheckoutFiles',
)

const host = TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))
const live = <A>(value: A) => Stream.succeed(value).pipe(Stream.concat(Stream.never))
const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const fixChecks = Locator.inside(panel, HtmlLocator.role('button', { name: 'Fix checks' }))

const mount = Effect.gen(function* () {
  const environments = yield* Queue.unbounded<ThreadEnvironment>()
  const interests = yield* Queue.unbounded<boolean>()
  const reads = yield* Queue.unbounded<Deferred.Deferred<DiffFiles>>()

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetCheckoutFiles: () =>
          Effect.gen(function* () {
            const result = yield* Deferred.make<DiffFiles>()

            yield* Queue.offer(reads, result)

            return yield* Deferred.await(result)
          }),
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
      }),
    ),
  )

  const watches = workspaceWatches(
    workspaceProtocol(live({ preview: false, threads: [detail] }), () => live(detail), undefined, {
      badges: live([badge({ status: { kind: 'ChecksFailing', count: 1 } })]),
      environment: (_, watchDiff = false) =>
        Stream.fromQueue(environments).pipe(Stream.onStart(Queue.offer(interests, watchDiff))),
    }),
    { token: () => undefined, lock: () => undefined },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        watches,
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: id })

  return { play, environments, interests, reads }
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

const local = (diffRevision: string | null, path: string) =>
  environment({
    pullRequests: [],
    diffRevision,
    changes: {
      files: [{ path, state: 'Added' }],
      total: 1,
      additions: 1,
      deletions: 0,
      ahead: 0,
      behind: 0,
      published: false,
    },
  })

const patch = (path: string, text: string): DiffFiles => ({
  base: 'main',
  head: null,
  total: 1,
  files: [{ path, state: 'Added', additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+${text}` }],
})

test('refreshes only the open local diff and keeps the line draft through superseded reads', async () => {
  await Effect.gen(function* () {
    const { play, environments, interests, reads } = yield* mount
    const send = HtmlLocator.role('button', { name: 'Send to agent' })
    const editor = HtmlLocator.role('textbox', { name: 'Comment on the selected lines' })

    yield* play.click(HtmlLocator.role('button', { name: /^Open environment/u }))

    expect(yield* Queue.take(interests)).toBe(false)

    yield* Queue.offer(environments, local(null, 'first.ts'))

    yield* play.click(Locator.inside(panel, HtmlLocator.role('button', { name: /^Changes/u })))

    expect(yield* Queue.take(interests)).toBe(true)

    yield* TestHost.settle

    expect(yield* Queue.size(reads)).toBe(1)

    const initial = yield* Queue.take(reads)

    yield* Queue.offer(environments, local('first', 'first.ts'))

    yield* TestHost.settle

    yield* Deferred.succeed(yield* Queue.take(reads), patch('first.ts', 'original'))

    yield* Deferred.succeed(initial, patch('first.ts', 'outdated'))

    yield* play.expect(Locator.text('original')).toExist()

    yield* Queue.offer(environments, local('moved', 'second.ts'))

    yield* TestHost.settle

    yield* Deferred.succeed(yield* Queue.take(reads), patch('second.ts', 'moved'))

    yield* play.expect(Locator.text('moved')).toExist()

    yield* play.click(HtmlLocator.role('button', { name: 'Comment on new line 1' }))

    yield* play.type(editor, 'check this')

    yield* play.expect(send).toBeDisabled(false)

    yield* Queue.offer(environments, local('intermediate', 'second.ts'))

    yield* TestHost.settle

    const slow = yield* Queue.take(reads)

    yield* play.expect(send).toBeDisabled()

    yield* play.type(editor, 'check this too')

    yield* play.expect(editor).toHaveValue('check this too')

    yield* Queue.offer(environments, local('latest', 'second.ts'))

    yield* TestHost.settle

    yield* Deferred.succeed(yield* Queue.take(reads), patch('second.ts', 'current'))

    yield* play.expect(Locator.text('current')).toExist()

    yield* Deferred.succeed(slow, patch('second.ts', 'stale'))

    yield* Queue.offer(environments, { ...local('latest', 'second.ts'), branch: 'renamed' })

    yield* TestHost.settle

    yield* play.expect(Locator.text('current')).toExist()

    yield* play.expect(editor).toHaveValue('check this too')

    expect(yield* Queue.size(reads)).toBe(0)

    yield* play.expect(send).toBeDisabled()

    yield* play.click(HtmlLocator.role('button', { name: 'Comment on new line 1' }))

    yield* play.expect(send).toBeDisabled(false)

    yield* play.expect(editor).toHaveValue('check this too')

    yield* play.click(HtmlLocator.role('button', { name: 'Overview' }))

    expect(yield* Queue.take(interests)).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(host), Effect.timeout('30 seconds'), Effect.runPromise)
})
