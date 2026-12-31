import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { backgroundWatch } from './background-watch.ts'
import { git } from './git-checkout.ts'
import type { RemoteCommand } from './remote-commands.ts'
import { archivedAndCleaned, pollUntil, run, tagged, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { savedEvents } from './thread-attempt.ts'
import { existingWorktree } from './thread-creation.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const settings = { systemPrompt: '', model: 'stub', thinking: 'low', speed: 'standard' } as const

const scenario = Effect.fnUntraced(function* (
  commands: ReadonlyArray<string | { readonly background: string }>,
  duringRun: Effect.Effect<void> = Effect.void,
) {
  const { fs, directory, database, cwd: project, id } = yield* threadProject
  const root = yield* fs.realPath(directory)
  const managed = join(root, 'managed')

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Seed'])

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => managed, 0, [join(root, 'temporary')]).pipe(
      Layer.provideMerge(threadCatalogLayer(database)),
    ),
  )

  const catalog = Layer.succeedContext(services)
  const threads = Context.get(services, ThreadCatalog)
  const authority = yield* makeThreadAuthority

  const provider = scriptedProvider(
    commands.flatMap((cmd, index) => [
      () =>
        Stream.make(
          exec(
            `run-${index}`,
            typeof cmd === 'string'
              ? `text(await tools.exec_command(${JSON.stringify({ cmd, shell: '/bin/sh', login: false })}))`
              : `text(await tools.background_command(${JSON.stringify({ action: 'start', command: cmd.background, completion: 'resume' })}))`,
          ),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.fromEffect(duringRun).pipe(
          Stream.drain,
          Stream.concat(Stream.make(assistantText('Done.'), responseEnded())),
        ),
    ]),
  )

  const built = yield* Layer.build(
    threadArchiveLayer(authority).pipe(
      Layer.provideMerge(
        threadExecutionLayer(
          database,
          authority,
          () => provider.layer,
          catalog,
          directory,
          undefined,
          undefined,
          undefined,
          Context.get(services, WorktreeReclaim).recovery,
        ),
      ),
      Layer.provide(catalog),
    ),
  )

  const execution = Context.get(built, ThreadExecution)
  const reclaim = Context.get(services, WorktreeReclaim)
  let submitted = 0

  const runNext = Effect.gen(function* () {
    submitted++

    yield* execution.submit({ id, inputId: InputId.make(`input-${submitted}`), text: 'Work.' })

    yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)
  })

  const placed = (thread = id) =>
    threads.find(thread).pipe(
      Effect.map(Option.getOrThrow),
      Effect.map(({ cwd, project: owner }) => ({ cwd, project: owner })),
    )

  const history = savedEvents(database, id)

  const outputs = history.pipe(
    Effect.map((events) =>
      tagged(events, 'ToolCallFinished')
        .filter(({ nested }) => nested)
        .map(({ outcome }) => outcome),
    ),
  )

  return {
    archive: Context.get(built, ThreadArchive),
    authority,
    execution,
    fs,
    history,
    id,
    managed,
    outputs,
    placed,
    project,
    reclaim,
    root,
    runNext,
    threads,
  }
})

test('moves the thread and its workers after the run, and the next run starts in the worktree', () =>
  run(
    Effect.gen(function* () {
      const observed: Array<string> = []

      const world: Effect.Success<ReturnType<typeof scenario>> = yield* scenario(
        ['git worktree add -q ../feature -b feat/x', 'pwd -P'],
        Effect.suspend(() => Effect.map(world.placed(), ({ cwd }) => observed.push(cwd))).pipe(
          Effect.orDie,
          Effect.asVoid,
        ),
      )

      const { execution, id, outputs, placed, project, root, runNext, threads } = world
      const worker = ThreadId.make('worker')
      const reached: Array<RemoteCommand> = []

      yield* threads.prepareWorker(worker, id)

      const watched = yield* execution.changes.subscribe(worker)

      execution.remoteCommands.subscribe((command) => reached.push(command))

      yield* runNext

      const followed = { cwd: join(root, 'feature'), project }

      expect(observed).toEqual([project])
      expect(yield* placed()).toEqual(followed)
      expect(yield* placed(worker)).toEqual(followed)
      expect(yield* threads.branches.find(followed.cwd)).toEqual(Option.none())
      expect(yield* watched.take).toEqual(new Set(['Interactive']))
      expect(reached).toEqual([{ thread: id, cwd: followed.cwd, reach: 'Checkout' }])

      yield* runNext

      expect((yield* outputs).at(-1)).toMatchObject({
        content: { output: `${join(root, 'feature')}\n` },
      })
    }),
  ))

test.each([
  ['a detached worktree', 'git worktree add -q --detach ../feature'],
  ['a temporary worktree', 'git worktree add -q ../temporary/feature -b feat/x'],
  ['a locked worktree', 'git worktree add -q --lock ../feature -b feat/x'],
  [
    'a removed worktree',
    'git worktree add -q ../feature -b feat/x && git worktree remove ../feature',
  ],
  [
    'two worktrees',
    'git worktree add -q ../feature -b feat/x && git worktree add -q ../other -b feat/y',
  ],
  [
    'a second worktree with an unknown path',
    'WT=../other; git worktree add -q ../feature -b feat/x && git worktree add -q "$WT"',
  ],
  ['a failed command', 'git worktree add -q ../feature -b feat/x; exit 3'],
  ['a worktree that existed before', 'git worktree add -q ../existing -b feat/x || true'],
  ['a worktree another thread uses', 'git worktree add -q ../reserved -b feat/x'],
])('stays in the main checkout after %s', (_name, command) =>
  run(
    Effect.gen(function* () {
      const { placed, project, root, runNext, threads } = yield* scenario([command])

      yield* git(project, ['worktree', 'add', '-q', join(root, 'existing'), '-b', 'existing'])

      yield* threads.create({ ...settings, cwd: join(root, 'reserved'), project })

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: project, project: null })
    }),
  ),
)

test('waits for a busy worker and moves after the next run', () =>
  run(
    Effect.gen(function* () {
      const { authority, id, placed, project, root, runNext, threads } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
        'true',
      ])

      const worker = ThreadId.make('worker')

      yield* threads.prepareWorker(worker, id)

      yield* authority.withOwnership(worker, () => runNext)

      expect(yield* placed()).toEqual({ cwd: project, project: null })

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: join(root, 'feature'), project })
    }),
  ))

test('returns to the main checkout after its agent removes the worktree and never follows it again', () =>
  run(
    Effect.gen(function* () {
      const { placed, project, root, runNext } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
        'cd ../project && git worktree remove ../feature',
        'git worktree add -q ../feature feat/x',
      ])

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: join(root, 'feature'), project })

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: project, project: null })

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: project, project: null })
    }),
  ))

test('starts in the main checkout when the worktree was removed between runs', () =>
  run(
    Effect.gen(function* () {
      const { outputs, placed, project, root, runNext } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
        'pwd -P',
      ])

      yield* runNext

      yield* git(project, ['worktree', 'remove', join(root, 'feature')])

      yield* runNext

      expect(yield* placed()).toEqual({ cwd: project, project: null })

      expect((yield* outputs).at(-1)).toMatchObject({
        content: { output: `${join(root, 'project')}\n` },
      })
    }),
  ))

test('leaves a missing worktree that Git still lists to checkout recovery', () =>
  run(
    Effect.gen(function* () {
      const { fs, placed, project, root, runNext } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
      ])

      yield* runNext

      yield* fs.remove(join(root, 'feature'), { recursive: true })

      expect((yield* Effect.flip(runNext)).reason).toBe('WorktreeConflict')
      expect(yield* placed()).toEqual({ cwd: join(root, 'feature'), project })
    }),
  ))

test('archive and deletion keep a followed worktree inside and outside the managed folder', () =>
  run(
    Effect.gen(function* () {
      const outside = yield* scenario(['git worktree add -q ../feature -b feat/x'])

      yield* outside.runNext

      yield* outside.fs.writeFileString(join(outside.root, 'feature', 'draft'), 'Unsaved')

      expect(yield* archivedAndCleaned(outside.archive, outside.id)).toEqual({ _tag: 'None' })

      expect(yield* outside.fs.readFileString(join(outside.root, 'feature', 'draft'))).toBe(
        'Unsaved',
      )

      const inside = yield* scenario(['git worktree add -q ../managed/feature -b feat/x'])
      const path = join(inside.managed, 'feature')

      yield* inside.runNext

      expect(yield* inside.placed()).toEqual({ cwd: path, project: inside.project })

      expect(
        yield* inside.reclaim.planDiscard({ project: inside.project, cwd: path }, [inside.id]),
      ).toEqual({ worktree: null, pending: null })

      expect(yield* archivedAndCleaned(inside.archive, inside.id)).toEqual({ _tag: 'None' })

      yield* inside.reclaim.scheduled

      expect(yield* inside.fs.exists(path)).toBe(true)
    }),
  ))

test('a followed worktree outside the managed folder counts as a checkout of the project', () =>
  run(
    Effect.gen(function* () {
      const { project, reclaim, root, runNext, threads } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
      ])

      const other = join(root, 'other')

      yield* git(project, ['worktree', 'add', '-q', other, '-b', 'other'])

      yield* threads.create({ ...settings, cwd: other, project })

      yield* runNext

      const found = (path: string) => existingWorktree(threads, reclaim, project, path)

      expect(yield* found(join(root, 'feature'))).toBe(join(root, 'feature'))
      expect((yield* Effect.flip(found(other))).reason).toBe('NotFound')
    }),
  ))

test('the run that a background command resumes starts in the worktree it created', () =>
  run(
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>()

      const { execution, id, outputs, root } = yield* scenario(
        [{ background: 'git worktree add -q ../feature -b feat/x' }, 'pwd -P'],
        Deferred.await(release),
      )

      yield* execution.submit({ id, inputId: InputId.make('start'), text: 'Work.' })

      yield* backgroundWatch(execution.background)
        .WatchBackgroundCommands({ id })
        .pipe(
          Stream.filter((items) => items.some(({ status }) => status === 'completed')),
          Stream.runHead,
        )

      yield* Deferred.succeed(release, undefined)

      const finished = yield* pollUntil(outputs, ({ length }) => length === 2)

      expect(finished.at(-1)).toMatchObject({
        content: { output: `${join(root, 'feature')}\n` },
      })
    }),
  ))

test('a removed worktree stops later runs from waiting for other worktree work', () =>
  run(
    Effect.gen(function* () {
      const { history, reclaim, runNext } = yield* scenario([
        'git worktree add -q ../feature -b feat/x && git worktree remove ../feature',
        'true',
      ])

      yield* runNext

      yield* reclaim.exclusive(runNext).pipe(Effect.timeout('10 seconds'))

      expect(tagged(yield* history, 'RunEnded')).toHaveLength(2)
    }),
  ))

test('an input sent while the finished run changes checkout starts the next run there', () =>
  run(
    Effect.gen(function* () {
      const { execution, history, id, outputs, reclaim, root } = yield* scenario([
        'git worktree add -q ../feature -b feat/x',
        'pwd -P',
      ])

      const next = yield* reclaim.exclusive(
        Effect.gen(function* () {
          yield* execution.submit({ id, inputId: InputId.make('first'), text: 'Work.' })

          yield* pollUntil(history, (events) => tagged(events, 'RunEnded').length === 1)

          const submitted = yield* execution
            .submit({ id, inputId: InputId.make('second'), text: 'Continue.', continuation: true })
            .pipe(Effect.forkScoped({ startImmediately: true }))

          yield* Effect.sleep('200 millis')

          return submitted
        }),
      )

      expect(yield* Fiber.join(next)).toBe(InputId.make('second'))

      const finished = yield* pollUntil(outputs, ({ length }) => length === 2)

      expect(finished.at(-1)).toMatchObject({
        content: { output: `${join(root, 'feature')}\n` },
      })
    }),
  ))
