import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option, Stream } from 'effect'
import { Statement } from 'effect/sql'

import {
  responseEnded,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import { failure, run } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const accounts = [
  { provider: 'Codex', id: 'first', label: 'First' },
  { provider: 'Codex', id: 'second', label: 'Second' },
] as const

const server = Effect.fnUntraced(function* (directory: string, database: string) {
  const fs = yield* FileSystem.FileSystem
  const cwd = join(directory, 'project')
  const requests: Array<ModelRequest> = []

  yield* fs.makeDirectory(cwd)

  const provider = Layer.succeed(ModelProvider, {
    models: withOtherProvider,
    accounts: () => Effect.succeed(accounts),
    stream: (request) => {
      requests.push(request)

      return Stream.unwrap(
        Effect.map(Clock.currentTimeMillis, (observedAt) =>
          Stream.make(
            {
              _tag: 'QuotaObserved',
              observation: {
                provider: 'Codex',
                account: 'first',
                window: 300,
                usedPercent: 100,
                resetsAt: observedAt + 3_600_000,
                observedAt,
              },
            } as const,
            responseEnded(),
          ),
        ),
      )
    },
  })

  const catalogContext = yield* Layer.build(threadCatalogLayer(database, 'Resident'))
  const catalog = Context.get(catalogContext, ThreadCatalog)

  const execution = Context.get(
    yield* Layer.build(
      threadExecutionLayer(
        database,
        yield* makeThreadAuthority,
        () => provider,
        Layer.succeedContext(catalogContext),
        directory,
      ).pipe(Layer.provide(BunServices.layer)),
    ),
    ThreadExecution,
  )

  const create = () =>
    catalog.create({
      cwd,
      systemPrompt: 'Fixture.',
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })

  const submit = (id: ThreadId, text: string) =>
    execution
      .submit({ id, inputId: InputId.make(text), text })
      .pipe(Effect.andThen(Stream.runDrain(execution.follow({ id, after: 0, resume: false }))))

  return { fs, cwd, catalog, execution, requests, create, submit }
})

const withServer = <A, E>(
  scenario: (
    services: Effect.Success<ReturnType<typeof server>>,
    statements: ReadonlyArray<string>,
  ) => Effect.Effect<A, E>,
) => {
  const statements: Array<string> = []

  const record: Statement.Transformer = (statement) =>
    Effect.sync(() => {
      statements.push(statement.compile()[0].replaceAll(/\s+/gu, ' ').trim())

      return statement
    })

  return run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-resident-' })
      const database = join(directory, 'threads.sqlite')

      yield* Effect.flatMap(server(directory, database), (services) =>
        scenario(services, statements),
      ).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }).pipe(Effect.provideService(Statement.CurrentTransformer, record)),
  )
}

test('a submission reads a resident thread and follows its committed settings', () =>
  withServer(({ create, execution, requests, submit }, statements) =>
    Effect.gen(function* () {
      const id = yield* create()

      yield* submit(id, 'first')

      const before = statements.length

      yield* submit(id, 'second')

      expect(
        statements
          .slice(before)
          .filter((statement) => statement === 'SELECT * FROM threads WHERE id = ?'),
      ).toEqual([])

      yield* execution.updateSettings({ id, model: 'stub-mini', speed: 'standard' })

      yield* submit(id, 'third')

      expect(requests.map(({ model }) => model)).toEqual(['stub', 'stub', 'stub-mini'])
    }),
  ))

test('a resident thread does not admit input after archive, deletion or a missing directory', () =>
  withServer(({ fs, cwd, catalog, create, requests, submit }) =>
    Effect.gen(function* () {
      const id = yield* create()
      const refusal = (text: string) => Effect.map(Effect.result(submit(id, text)), failure)

      yield* submit(id, 'first')

      yield* fs.remove(cwd, { recursive: true })

      expect(yield* refusal('missing')).toMatchObject({ reason: 'WorkingDirectoryMissing' })

      yield* fs.makeDirectory(cwd)

      yield* catalog.archives.archive(id, 5)

      expect(yield* refusal('archived')).toMatchObject({ reason: 'Archived' })

      yield* catalog.archives.unarchive(id)

      yield* submit(id, 'second')

      yield* catalog.deletions.remove(id, yield* catalog.deletions.snapshot(id), null)

      expect(yield* refusal('deleted')).toMatchObject({ reason: 'NotFound' })
      expect(requests).toHaveLength(2)
    }),
  ))

test('later runs share quota storage after the run that opened it ends', () =>
  withServer(({ create, requests, submit }, statements) =>
    Effect.gen(function* () {
      yield* submit(yield* create(), 'first')

      yield* submit(yield* create(), 'second')

      expect(requests.map(({ account }) => Option.getOrNull(account))).toEqual(['first', 'second'])

      expect(
        statements.filter((statement) => statement.endsWith("name = 'provider_quota'")),
      ).toHaveLength(2)
    }),
  ))

test('a warm run releases its checkout and a retargeted alias honors the new reservation', () =>
  withServer(({ fs, cwd, catalog, create, execution, requests, submit }) =>
    Effect.gen(function* () {
      const first = cwd + '-first'
      const second = cwd + '-second'

      yield* fs.rename(cwd, first)

      yield* fs.makeDirectory(second)

      yield* git(first, ['init', '--quiet'])

      yield* git(second, ['init', '--quiet'])

      yield* fs.symlink(first, cwd)

      const id = yield* create()

      yield* submit(id, 'first')

      yield* Effect.scoped(execution.checkout.reserveSwitch(first, catalog))

      yield* fs.remove(cwd)

      yield* fs.symlink(second, cwd)

      const blocked = yield* Effect.scoped(
        execution.checkout
          .reserveSwitch(second, catalog)
          .pipe(Effect.andThen(Effect.flip(submit(id, 'second')))),
      )

      expect(blocked).toMatchObject({ reason: 'Busy' })

      yield* submit(id, 'second')

      expect(requests).toHaveLength(2)
    }),
  ))
