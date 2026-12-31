import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  exec,
  hold,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import {
  archivedAndCleaned,
  capture,
  createThread,
  pollUntil,
  resultOf,
  run,
  serve,
  submitWhenParked,
  teamProvider,
  threadProject,
} from './scenario.test-utils.ts'
import { TraceRetention } from './server-trace.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { commit } from './worktree-placement.fixture.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const project = Effect.gen(function* () {
  const fixture = yield* threadProject
  const root = yield* fixture.fs.realPath(fixture.cwd)
  const home = join(yield* fixture.fs.realPath(fixture.directory), 'home')

  yield* git(root, ['init', '--quiet', '--initial-branch=main'])

  yield* fixture.fs.writeFileString(join(root, 'shared.txt'), 'original\n')

  yield* git(root, ['add', '-A'])

  yield* git(root, [...commit, '--quiet', '-m', 'initial'])

  const worktree = (worker: ThreadId) => join(home, '.harness/task-worktrees/project', worker)

  return { ...fixture, root, home, worktree }
})

const shell = (id: string, command: string) => () =>
  Stream.make(
    exec(id, `await tools.exec_command({ cmd: ${JSON.stringify(command)} })`),
    responseEnded('ToolUse'),
  )

const says = (text: string) => () => Stream.make(assistantText(text), responseEnded())

const isolated = (...tasks: ReadonlyArray<string>) =>
  Stream.make(
    ...tasks.map((task, index) => toolCall('delegate', `task-${index}`, { task, isolate: true })),
    responseEnded('ToolUse'),
  )

const untilSettled = (continued: Deferred.Deferred<ModelRequest>) => (request: ModelRequest) =>
  request.messages.some(
    (message) =>
      message._tag === 'ToolResult' && JSON.stringify(message.outcome).includes('still working'),
  )
    ? says('Waiting.')()
    : capture(continued)(request)

const content = (request: ModelRequest, toolCallId: string) =>
  JSON.stringify(resultOf(request, toolCallId)?.outcome)

const report = (request: ModelRequest, toolCallId: string) => {
  const outcome = resultOf(request, toolCallId)?.outcome

  return outcome?._tag === 'Completed' ? String(outcome.content) : ''
}

const harnessRefs = (root: string) =>
  git(root, ['for-each-ref', '--format=%(refname)', 'refs/harness']).pipe(
    Effect.map((refs) => refs.split('\n').filter(Boolean)),
  )

const results = (refs: ReadonlyArray<string>) => refs.filter((ref) => ref.endsWith('/result'))

test('gives each isolated worker its own worktree and returns each result with its command', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const next = untilSettled(continued)

  const provider = teamProvider(
    [() => isolated('Write first.', 'Write second.'), next, next, next],
    {
      'Write first.': [
        shell('write', String.raw`printf 'first\n' > shared.txt`),
        says('Wrote it.'),
      ],
      'Write second.': [
        shell('write', String.raw`printf 'second\n' > shared.txt`),
        says('Wrote it.'),
      ],
    },
  )

  await run(
    Effect.gen(function* () {
      const { database, root, home, fs, worktree } = yield* project

      const id = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.create({
          cwd: root,
          systemPrompt: `<location>${root}/.agents/skills/x/SKILL.md</location>`,
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        }),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      const execution = yield* serve(database, provider, home)

      yield* execution.submit({ id, inputId: InputId.make('write'), text: 'Write.' })

      const last = yield* Deferred.await(continued)

      const first = provider.worker('Write first.')
      const events = yield* savedEvents(database, id)

      const saved = yield* Effect.flatMap(ThreadCatalog, (catalog) => catalog.find(first)).pipe(
        Effect.provide(threadCatalogLayer(database)),
      )

      expect(saved).toMatchObject({ value: { cwd: worktree(first), project: root } })

      expect(saved).toMatchObject({
        value: {
          systemPrompt: expect.stringContaining(
            `<location>${worktree(first)}/.agents/skills/x/SKILL.md</location>\n\n# Isolated worktree`,
          ),
        },
      })

      expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toMatchObject([
        { isolation: { base: expect.stringMatching(/^[0-9a-f]{40}$/u) } },
        { isolation: { base: expect.stringMatching(/^[0-9a-f]{40}$/u) } },
      ])

      expect(yield* fs.readFileString(join(root, 'shared.txt'))).toBe('original\n')

      expect(report(last, 'task-0')).toContain(`Worktree: ${worktree(first)}`)
      expect(report(last, 'task-0')).toContain('Changed files (1):\nM shared.txt')
      expect(report(last, 'task-0')).toEndWith(`Worker ${first} finished:\n\nWrote it.`)

      const second = provider.worker('Write second.')

      expect(yield* fs.readFileString(join(worktree(first), 'shared.txt'))).toBe('first\n')
      expect(yield* fs.readFileString(join(worktree(second), 'shared.txt'))).toBe('second\n')
      expect(results(yield* harnessRefs(root))).toHaveLength(2)
    }),
  )
})

test('replies to a coordinator and cancels another while eight checkout hooks are stuck', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const stuck = Array.from({ length: 8 }, (_, index) => `Wait ${index}.`)

  const provider = teamProvider(
    [
      () => isolated(...stuck),
      () => Stream.make(toolCall('delegate', 'read', { task: 'Read.' }), responseEnded('ToolUse')),
      untilSettled(continued),
      untilSettled(continued),
    ],
    { 'Read.': [says('Read it.')] },
  )

  await run(
    Effect.gen(function* () {
      const { database, id, cwd, root, home, fs } = yield* project
      const held = join(root, '.git/held')
      const log = join(root, '.git/hooks.log')
      const hook = join(root, '.git/hooks/post-checkout')

      yield* fs.writeFileString(held, '')

      yield* fs.writeFileString(log, '')

      yield* fs.writeFileString(
        hook,
        `#!/bin/sh\necho started >> '${log}'\nwhile [ -e '${held}' ]; do sleep 0.05; done\necho finished >> '${log}'\n`,
      )

      yield* fs.chmod(hook, 0o755)

      const steps = fs.readFileString(log).pipe(Effect.map((text) => text.split('\n').slice(0, -1)))
      const other = yield* createThread(database, cwd)
      const execution = yield* serve(database, provider, home)

      yield* execution.submit({ id, inputId: InputId.make('isolate'), text: 'Isolate.' })

      yield* pollUntil(steps, (lines) => lines.length === 8)

      yield* execution.submit({ id: other, inputId: InputId.make('share'), text: 'Share.' })

      expect(report(yield* Deferred.await(continued), 'read')).toContain('Read it.')

      yield* execution.cancel(id, provider.requestAt(0).runId)

      expect(yield* steps).toEqual(Array.from({ length: 8 }, () => 'started'))

      yield* fs.remove(held)

      yield* pollUntil(steps, (lines) => lines.length === 16)

      yield* pollUntil(harnessRefs(root), (refs) => results(refs).length === 8)

      const cancelled = (yield* savedEvents(database, id)).flatMap((event) =>
        event._tag === 'TaskDelegated' ? [event.worker] : [],
      )

      expect(cancelled).toHaveLength(8)

      expect(yield* Effect.forEach(cancelled, (worker) => savedEvents(database, worker))).toEqual(
        cancelled.map(() => []),
      )
    }),
  )
})

test('saves the partial work of a stopped worker before the same worker takes its next task', async () => {
  const writing = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const next = untilSettled(continued)

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      () => isolated('Write partial.'),
      () => {
        const worker = provider.worker('Write partial.')

        return Stream.make(
          toolCall('stop_worker', 'stop', { worker }),
          toolCall('message_worker', 'redirect', { worker, text: 'Write more.' }),
          responseEnded('ToolUse'),
        )
      },
      next,
      next,
    ],
    {
      'Write partial.': [
        shell('write', String.raw`printf 'partial\n' > partial.txt`),
        () => hold(writing),
      ],
      'Write more.': [shell('write', String.raw`printf 'more\n' > more.txt`), says('Wrote more.')],
    },
  )

  await run(
    Effect.gen(function* () {
      const { database, id, root, home, worktree } = yield* project
      const execution = yield* serve(database, provider, home)

      yield* execution.submit({ id, inputId: InputId.make('write'), text: 'Write.' })

      yield* Deferred.await(writing)

      yield* submitWhenParked(execution, {
        id,
        inputId: InputId.make('steer'),
        text: 'Write something else.',
      })

      const last = yield* Deferred.await(continued)

      const worker = provider.worker('Write more.')

      expect(content(last, 'stop')).toContain(
        `It works in its own worktree ${worktree(worker)}, from base`,
      )

      expect(content(last, 'stop')).toContain('refs/harness/tasks/')
      expect(content(last, 'stop')).not.toContain('share your working directory')
      expect(report(last, 'redirect')).toContain('Changed files (2):\nA more.txt\nA partial.txt\n')

      expect(report(last, 'redirect')).toContain('changes of earlier tasks of this worker')

      const refs = yield* harnessRefs(root)

      const commits = yield* Effect.forEach(refs, (ref) =>
        git(root, ['ls-tree', '--name-only', ref]),
      )

      expect(commits.map((files) => files.split('\n')).sort((a, b) => a.length - b.length)).toEqual(
        [
          ['shared.txt'],
          ['shared.txt'],
          ['partial.txt', 'shared.txt'],
          ['partial.txt', 'shared.txt'],
          ['more.txt', 'partial.txt', 'shared.txt'],
        ],
      )
    }),
  )
})

const lifecycle = Effect.fnUntraced(function* (provider: ReturnType<typeof teamProvider>) {
  const fixture = yield* project
  const { database, home } = fixture
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))

  const authority = yield* makeThreadAuthority

  const execution = threadExecutionLayer(
    database,
    authority,
    () => provider.layer,
    catalog,
    home,
  ).pipe(Layer.provide(BunServices.layer))

  const reclaim = worktreeReclaimLayer(() => join(home, 'worktrees')).pipe(
    Layer.provide([catalog, BunServices.layer]),
  )

  const services = yield* Layer.build(
    Layer.merge(threadArchiveLayer(authority), threadDeletionLayer(authority)).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          execution,
          reclaim,
          catalog,
          Layer.succeed(TraceRetention, { forgetThreads: () => Effect.void }),
          BunServices.layer,
        ),
      ),
    ),
  )

  return {
    ...fixture,
    execution: Context.get(services, ThreadExecution),
    archive: Context.get(services, ThreadArchive),
    deletion: Context.get(services, ThreadDeletion),
    threads: Context.get(services, ThreadCatalog),
  }
})

test('saves cancelled work, removes the worktree on archive, and recreates it for a later message', async () => {
  const writing = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<ModelRequest>()
  const next = untilSettled(continued)

  const provider: ReturnType<typeof teamProvider> = teamProvider(
    [
      () => isolated('Write partial.'),
      () =>
        Stream.make(
          toolCall('message_worker', 'again', {
            worker: provider.worker('Write partial.'),
            text: 'Write more.',
          }),
          responseEnded('ToolUse'),
        ),
      next,
    ],
    {
      'Write partial.': [
        shell('write', String.raw`printf 'partial\n' > partial.txt`),
        () => hold(writing),
      ],
      'Write more.': [shell('read', 'cat partial.txt > more.txt'), says('Wrote more.')],
    },
  )

  await run(
    Effect.gen(function* () {
      const { database, cwd, id, root, fs, worktree, execution, archive, deletion, threads } =
        yield* lifecycle(provider)

      yield* execution.submit({ id, inputId: InputId.make('write'), text: 'Write.' })

      yield* Deferred.await(writing)

      const worker = provider.worker('Write partial.')

      expect(yield* threads.worktrees(cwd)).toEqual([])

      yield* execution.cancel(id, provider.requestAt(0).runId)

      const [saved = ''] = results(
        yield* pollUntil(harnessRefs(root), (refs) => results(refs).length === 1),
      )

      expect(yield* git(root, ['show', `${saved}:partial.txt`])).toBe('partial')

      yield* archivedAndCleaned(archive, id)

      expect(yield* fs.exists(worktree(worker))).toBe(false)
      expect(yield* harnessRefs(root)).toContain(saved)

      yield* archive.unarchive(id)

      yield* submitWhenParked(execution, {
        id,
        inputId: InputId.make('again'),
        text: 'Write again.',
      })

      const last = yield* Deferred.await(continued)

      expect(report(last, 'again')).toContain('Changed files (2):\nA more.txt\nA partial.txt\n')
      expect(yield* fs.readFileString(join(worktree(worker), 'more.txt'))).toBe('partial\n')
      expect((yield* savedEvents(database, worker)).at(-1)?._tag).toBe('RunEnded')

      yield* pollUntil(execution.activeRuns, (count) => count === 0)

      yield* deletion.remove(id, yield* deletion.impact(id))

      expect(yield* fs.exists(worktree(worker))).toBe(false)
      expect(results(yield* harnessRefs(root))).toHaveLength(2)
      expect(yield* git(root, ['worktree', 'list', '--porcelain'])).not.toContain('task-worktrees')
    }),
  )
})

test('refuses isolation outside Git with a tool error and delegates the sibling', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = teamProvider(
    [
      () =>
        Stream.make(
          toolCall('delegate', 'task-0', { task: 'Write first.', isolate: true }),
          toolCall('delegate', 'task-1', { task: 'Write second.' }),
          responseEnded('ToolUse'),
        ),
      capture(continued),
    ],
    { 'Write second.': [says('Done.')] },
  )

  await run(
    Effect.gen(function* () {
      const { database, directory, id } = yield* threadProject
      const execution = yield* serve(database, provider, join(directory, 'home'))

      yield* execution.submit({ id, inputId: InputId.make('write'), text: 'Write.' })

      const last = yield* Deferred.await(continued)

      const events = yield* savedEvents(database, id)

      expect(content(last, 'task-0')).toContain(
        'isolate needs a Git repository with a working tree.',
      )

      expect(events.filter(({ _tag }) => _tag === 'TaskDelegated')).toMatchObject([
        { toolCallId: 'task-1' },
      ])
    }),
  )
})
