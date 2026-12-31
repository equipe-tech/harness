import { Database } from 'bun:sqlite'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadOrigin } from '@harness/contracts/thread-event'
import { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { CommandSessions } from '@harness/tools/command-sessions'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { makeCheckoutAccess } from './checkout-access.ts'
import { makeCompletionPolicies } from './completion-policy.ts'
import { git } from './git-checkout.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { fakeGitHub, follow, gate, pullRequest, server, start } from './pull-request.fixture.ts'
import { ThreadExecution } from './thread-execution.ts'

const inputId = InputId.make('input')
export const runId = RunId.make('run')

export const queued = {
  _tag: 'InputQueued',
  inputId,
  text: 'Fix input',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

export const fixture = Effect.gen(function* () {
  const { database, project, thread, catalog } = yield* server()
  const authority = yield* makeThreadAuthority
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const fs = yield* FileSystem.FileSystem
  const executions = Context.get(yield* Layer.build(ThreadExecution.readOnly), ThreadExecution)
  const { checkout } = makeCheckoutAccess(fs)

  const { withIdleCheckout } = Context.get(
    yield* Layer.build(CommandSessions.layer),
    CommandSessions,
  )

  const execution = { ...executions, checkout, withIdleCheckout }
  const github = fakeGitHub()

  const finished = Effect.fnUntraced(function* (cwd: string = project, origin?: ThreadOrigin) {
    const id = yield* thread(cwd)

    yield* TestClock.setTime(100)

    yield* store.appendBatch(id, [
      { ...queued, ...(origin && { origin }) },
      { _tag: 'InputAccepted', inputId, runId },
    ])

    yield* TestClock.setTime(200)

    yield* store.append(id, { _tag: 'RunEnded', runId })

    yield* catalog.markRead(id, 3)

    using db = new Database(database)

    db.run('UPDATE threads SET lifecycle_touched_at = 200 WHERE id = ?', [id])

    return id
  })

  const open = Effect.fnUntraced(function* (id: ThreadId, now: number = 86_400_200) {
    yield* TestClock.setTime(now)

    const { service } = yield* start(database, github, authority)

    yield* service.refresh(id)

    const pauseSweep = Effect.gen(function* () {
      const barrier = yield* gate

      const waiting = makeCompletionPolicies(
        database,
        authority,
        {
          ...execution,
          withIdleCheckout: (cwd, work) =>
            execution.withIdleCheckout(cwd, barrier.wait.pipe(Effect.andThen(work))),
        },
        service,
      )

      const sweep = yield* Effect.forkChild(waiting.sweep())

      yield* Deferred.await(barrier.entered)

      return Deferred.succeed(barrier.released, undefined).pipe(Effect.andThen(Fiber.join(sweep)))
    })

    return {
      service,
      policies: makeCompletionPolicies(database, authority, execution, service),
      pauseSweep,
    }
  })

  const saved = (id: ThreadId) => {
    using db = new Database(database, { readonly: true })

    return Schema.decodeUnknownSync(
      Schema.Struct({
        lifecycle: Schema.NullOr(Schema.fromJsonString(ThreadLifecycle)),
        read_sequence: Schema.Natural,
      }),
    )(db.query('SELECT lifecycle, read_sequence FROM threads WHERE id = ?').get(id))
  }

  const reopen = (id: ThreadId) =>
    makeThreadLifecycle(database, authority).change({
      id,
      sequence: 3,
      revision: saved(id).lifecycle?.revision ?? null,
      change: { _tag: 'Reopen' },
    })

  return {
    database,
    authority,
    project,
    catalog,
    execution,
    store,
    github,
    finished,
    open,
    saved,
    reopen,
  }
})

export const mergedWithoutTime = Effect.fnUntraced(function* (number: number, now: number) {
  const { project, database, authority, github, execution, finished } = yield* fixture
  const id = yield* finished()
  const head = yield* git(project, ['rev-parse', 'HEAD'])
  const target = pullRequest(number, 'change', head, { state: 'Merged', observedAt: 400 })
  const store = yield* makePullRequestStore(database)

  yield* store.observe(target)

  yield* store.save({ ...target, thread: id, source: 'Manual', dismissed: 0, linkedAt: 200 })

  yield* TestClock.setTime(now)

  const { service } = yield* start(database, github, authority)
  const policies = makeCompletionPolicies(database, authority, execution, service)
  const panel = yield* TestClock.withLive(follow(service.watch(id)))

  yield* panel.until(({ checked }) => checked)

  return { id, github, target, service, policies, panel }
})
