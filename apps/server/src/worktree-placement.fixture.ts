import { afterAll, beforeAll } from 'bun:test'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { readInputReceiptEvents } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import { threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import type { NameSuggestion } from './thread-naming.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

export const commit = [
  '-c',
  'user.name=Fixture',
  '-c',
  'user.email=fixture@example.com',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.hooksPath=/dev/null',
  'commit',
]

export const breakFileMonitor = Effect.fnUntraced(function* (project: string, checkout: string) {
  const fs = yield* FileSystem.FileSystem
  const monitor = join(yield* fs.makeTempDirectoryScoped(), 'monitor')

  yield* fs.writeFileString(monitor, "#!/bin/sh\nprintf 'token\\0'\n")

  yield* fs.chmod(monitor, 0o755)

  yield* git(project, ['config', 'core.fsmonitor', monitor])

  yield* git(project, ['config', 'core.fsmonitorHookVersion', '2'])

  yield* git(checkout, ['status'], undefined, { GIT_OPTIONAL_LOCKS: '1' })
})

export const templateRepository = (
  prefix: string,
  seed: (directory: string) => Effect.Effect<unknown, unknown>,
) => {
  let template: Promise<string> | undefined

  const create = async () => {
    const directory = await mkdtemp(join(tmpdir(), prefix))

    try {
      await Effect.runPromise(
        git(directory, ['init', '--quiet', '--initial-branch=main']).pipe(
          Effect.andThen(seed(directory)),
        ),
      )

      return directory
    } catch (error) {
      await rm(directory, { recursive: true, force: true })

      throw error
    }
  }

  const repository = () => (template ??= create())

  beforeAll(repository)

  afterAll(async () => {
    const directory = await template?.catch(() => undefined)

    template = undefined

    if (directory) {
      await rm(directory, { recursive: true, force: true })
    }
  })

  return repository
}

const seededRepository = templateRepository('harness-placement-template-', (directory) =>
  git(directory, [...commit, '--allow-empty', '-m', 'Seed']),
)

type Placement = {
  readonly provider?: ReturnType<typeof scriptedProvider>
  readonly suggest?: NameSuggestion
  readonly beforeInstructions?: (cwd: string) => Effect.Effect<void>
  readonly beforeCheckout?: (project: string) => Effect.Effect<void>
  readonly beforeRun?: Effect.Effect<void>
}

export const placement = Effect.fnUntraced(function* ({
  provider = scriptedProvider([() => Stream.make(assistantText('Done.'), responseEnded())]),
  suggest,
  beforeInstructions,
  beforeCheckout,
  beforeRun,
}: Placement = {}) {
  const { directory, database, cwd: project, id: source } = yield* threadProject
  const root = join(directory, 'linked-worktrees')
  const catalog = threadCatalogLayer(database)
  const service = yield* Effect.provide(ModelProvider, provider.layer)

  const connected = Layer.succeed(ModelProvider, {
    ...service,
    accounts: () => Effect.succeed([{ provider: 'Codex', id: 'work', label: 'Work' }]),
  })

  const authority = yield* makeThreadAuthority

  const execution = threadExecutionLayer(database, authority, () =>
    beforeRun ? Layer.unwrap(Effect.as(beforeRun, connected)) : connected,
  )

  const fs = yield* FileSystem.FileSystem
  const realRoot = join(yield* fs.realPath(directory), 'worktrees')

  yield* fs.makeDirectory(realRoot)

  yield* fs.symlink(realRoot, root)

  const files = Layer.succeed(FileSystem.FileSystem, {
    ...fs,
    readFileString: (path, encoding) => {
      if (beforeCheckout && path === join(directory, '.agents', 'AGENTS.md')) {
        return beforeCheckout(project).pipe(Effect.andThen(fs.readFileString(path, encoding)))
      }

      return beforeInstructions &&
        dirname(dirname(path)) === realRoot &&
        basename(path) === 'AGENTS.md'
        ? beforeInstructions(join(root, basename(dirname(path)))).pipe(
            Effect.andThen(fs.readFileString(path, encoding)),
          )
        : fs.readFileString(path, encoding)
    },
  })

  const services = yield* Layer.build(
    Layer.merge(
      threadCreationLayer(
        () => connected,
        () => root,
        directory,
        suggest,
      ),
      threadArchiveLayer(authority),
    ).pipe(
      Layer.provideMerge(
        Layer.merge(
          execution,
          worktreeReclaimLayer(() => root),
        ),
      ),
      Layer.provide(files),
      Layer.provideMerge(catalog),
      Layer.provide(BunServices.layer),
    ),
  )

  const template = yield* Effect.promise(seededRepository)

  yield* Effect.promise(() => cp(template, project, { recursive: true }))

  const threads = Context.get(services, ThreadCatalog)

  yield* threads.addProject(project)

  const request = {
    project,
    inputId: InputId.make('new-worktree'),
    text: 'Fix login',
    checkout: { _tag: 'NewWorktree', base: 'selected' } as const,
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  }

  return {
    database,
    authority,
    source,
    fs,
    threads,
    project,
    root,
    request,
    provider,
    creation: Context.get(services, ThreadCreation),
    execution: Context.get(services, ThreadExecution),
    reclaim: Context.get(services, WorktreeReclaim),
    archive: Context.get(services, ThreadArchive),
  }
})

export const waitingForName = Effect.fnUntraced(function* (
  provider?: ReturnType<typeof scriptedProvider>,
) {
  const placing = yield* Deferred.make<void>()
  const proceed = yield* Deferred.make<void>()
  const entered = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
  const release = yield* Deferred.make<string | null>()
  const interrupted = yield* Deferred.make<void>()
  const prompts: Array<Parameters<NameSuggestion>[0]> = []
  const receipts: Array<string | undefined> = []

  const scenario: Effect.Success<ReturnType<typeof placement>> = yield* placement({
    ...(provider && { provider }),
    beforeInstructions: () =>
      Deferred.succeed(placing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
    suggest: (prompt) =>
      Effect.gen(function* () {
        prompts.push(prompt)

        const id = Option.getOrThrow(yield* threads.createdBy(request.inputId).pipe(Effect.orDie))

        const [receipt] = yield* readInputReceiptEvents(database, id, request.inputId).pipe(
          Effect.orDie,
        )

        receipts.push(receipt?._tag)

        yield* Deferred.succeed(entered, yield* Effect.fiber)

        return yield* Deferred.await(release).pipe(
          Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
        )
      }),
  })

  const { request, creation, threads, execution, database } = scenario
  const input = { ...request, checkout: { ...request.checkout, base: 'main' }, account: 'work' }
  const create = creation.create(input)

  const creating = yield* Effect.forkChild(create)

  yield* Deferred.await(placing)

  const duplicate = yield* Effect.forkChild(create, { startImmediately: true })

  yield* Deferred.succeed(proceed, undefined)

  const naming = yield* Deferred.await(entered)

  const id = yield* Fiber.join(creating)
  const concurrent = yield* Fiber.join(duplicate)
  const path = Option.getOrThrow(yield* threads.find(id)).cwd

  const outputs = yield* Stream.runCollect(execution.follow({ id, after: 0, resume: false }))

  const finish = (name: string | null) =>
    Deferred.succeed(release, name).pipe(Effect.andThen(Fiber.join(naming)))

  return {
    ...scenario,
    id,
    concurrent,
    path,
    prompts,
    receipts,
    create,
    finish,
    interrupted,
    outputs,
  }
})

export const restart = ({
  database,
  provider,
  project,
  root,
  execution,
  reclaim,
}: Pick<
  Effect.Success<ReturnType<typeof placement>>,
  'database' | 'provider' | 'project' | 'root' | 'execution' | 'reclaim'
>) =>
  Layer.build(
    threadCreationLayer(
      () => provider.layer,
      () => root,
      project,
    ).pipe(
      Layer.provide([
        threadCatalogLayer(database),
        Layer.succeed(WorktreeReclaim, reclaim),
        Layer.succeed(ThreadExecution, execution),
      ]),
    ),
  ).pipe(Effect.map(Context.get(ThreadCreation)))
