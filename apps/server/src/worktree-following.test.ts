import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git } from './git-checkout.ts'
import type { RemoteCommand } from './remote-commands.ts'
import { archivedAndCleaned, run, tagged, threadProject } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const settings = { systemPrompt: '', model: 'stub', thinking: 'low', speed: 'standard' } as const

const scenario = Effect.fnUntraced(function* (
  commands: ReadonlyArray<string>,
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
            `text(await tools.exec_command(${JSON.stringify({ cmd, shell: '/bin/sh', login: false })}))`,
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

  const outputs = savedEvents(database, id).pipe(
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
    id,
    managed,
    outputs,
    placed,
    project,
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

test('archive keeps a followed worktree outside the managed folder and the commits of one inside', () =>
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

      yield* git(path, [...commit, '--allow-empty', '-m', 'Unpushed'])

      const head = yield* git(path, ['rev-parse', 'HEAD'])

      expect(yield* archivedAndCleaned(inside.archive, inside.id)).toEqual({
        _tag: 'Removed',
        path,
      })

      expect(yield* git(inside.project, ['rev-parse', 'refs/heads/feat/x'])).toBe(head)
    }),
  ))
