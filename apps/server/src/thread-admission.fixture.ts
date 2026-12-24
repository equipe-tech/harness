import { Database } from 'bun:sqlite'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import type { trackThreadRun } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Stream, Tracer } from 'effect'
import type { FileSystem, Scope } from 'effect'

import type { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import type { WorkerInbound } from '../../../packages/agent-loop/src/database-protocol.ts'
import { limited } from './quota-resume.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { automaticThreadTitle } from './thread-naming.ts'
import type { ProjectNameSuggestion } from './thread-naming.ts'

export type Posted = {
  readonly role: 'reader' | 'writer'
  readonly message: WorkerInbound
  readonly external: Database
}

type Wire = {
  before: (posted: Posted) => void
  readonly holdNext: (tag: WorkerInbound['_tag']) => Deferred.Deferred<void>
  readonly release: () => void
}

export const admissions = (at: number, act: (external: Database) => void) => {
  let seen = 0

  return ({ message, external }: Posted) => {
    if (message._tag === 'ThreadAdmission') {
      seen++

      if (seen === at) {
        act(external)
      }
    }
  }
}

export const databaseSpans = (names: Array<string>) =>
  Tracer.make({
    span: (options) => {
      if (options.name.startsWith('database.')) {
        names.push(options.name)
      }

      return new Tracer.NativeSpan(options)
    },
  })

export const queued = (inputId: InputId, text: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
})

export const finished = (inputId: InputId, text: string): ReadonlyArray<ThreadEventData> => {
  const runId = RunId.make(`run-${inputId}`)

  return [
    queued(inputId, text),
    { _tag: 'InputAccepted', inputId, runId },
    { _tag: 'RunEnded', runId },
  ]
}

export const wiredProject = <A, E>(
  program: (
    project: Effect.Success<typeof threadProject> & {
      readonly wire: Wire
      readonly external: Database
    },
  ) => Effect.Effect<A, E, ThreadStore | FileSystem.FileSystem | Scope.Scope>,
) =>
  run(
    Effect.gen(function* () {
      const project = yield* threadProject
      const held: Array<() => void> = []
      const holds = new Map<WorkerInbound['_tag'], Deferred.Deferred<void>>()

      const wire: Wire = {
        before: () => undefined,
        holdNext: (tag) => {
          const reached = Deferred.makeUnsafe<void>()

          holds.set(tag, reached)

          return reached
        },
        release: () => {
          for (const post of held.splice(0)) {
            post()
          }
        },
      }

      using external = new Database(join(project.directory, 'threads.sqlite'))

      external.run('PRAGMA busy_timeout = 5000')

      class Wired extends Worker {
        constructor(
          url: URL,
          readonly role: Posted['role'],
        ) {
          super(url)
        }

        override postMessage(message: WorkerInbound) {
          wire.before({ role: this.role, message, external })

          const reached = holds.get(message._tag)

          if (!reached) {
            super.postMessage(message)

            return
          }

          holds.delete(message._tag)

          held.push(() => super.postMessage(message))

          Deferred.doneUnsafe(reached, Effect.void)
        }
      }

      return yield* program({ ...project, wire, external }).pipe(
        Effect.scoped,
        Effect.provide(ThreadStore.sqlite(project.database)),
        Effect.provide(
          threadDatabaseWorkers(
            project.database,
            (url, readonly) => new Wired(url, readonly ? 'reader' : 'writer'),
          ),
        ),
        Effect.provide(BunServices.layer),
      )
    }),
  )

export const serveThreads = Effect.fnUntraced(function* (
  database: string,
  provider: ReturnType<typeof scriptedProvider>,
  options: {
    readonly suggest?: ProjectNameSuggestion
    readonly quota?: boolean
    readonly track?: typeof trackThreadRun
  } = {},
) {
  const catalog = yield* Layer.build(threadCatalogLayer(database))
  const threads = Context.get(catalog, ThreadCatalog)
  const service = yield* Effect.provide(ModelProvider, provider.layer)

  const titles = automaticThreadTitle(
    threads.organization,
    options.suggest ?? (() => Effect.succeed(null)),
  )

  const execution = Context.get(
    yield* Layer.build(
      threadExecutionLayer(
        database,
        () => provider.layer,
        Layer.succeedContext(catalog),
        undefined,
        titles,
        undefined,
        options.quota === true
          ? { models: service.models, usage: () => Effect.succeed(limited) }
          : undefined,
        options.track,
      ).pipe(Layer.provide(BunServices.layer)),
    ),
    ThreadExecution,
  )

  const idle = execution.working.pipe(
    Stream.filter((working) => !working),
    Stream.runHead,
  )

  return { threads, execution, idle }
})
