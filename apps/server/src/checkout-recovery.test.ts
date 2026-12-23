import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { access, workspaceClient } from './attachments.fixture.ts'
import { createBranch, git } from './git-checkout.ts'
import { localProjectFolders } from './project-folders.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { localWorkspace } from './workspace.ts'
import { commit } from './worktree-placement.fixture.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const fixture = Effect.gen(function* () {
  const { directory, fs, database, cwd: project } = yield* threadProject
  const root = join(yield* fs.realPath(directory), 'worktrees')
  const cwd = join(root, 'owned')
  const branch = 'fix/answer'
  const token = 'harness-placement-recovery'
  const catalog = Layer.succeedContext(yield* Layer.build(threadCatalogLayer(database)))
  const threads = yield* ThreadCatalog.pipe(Effect.provide(catalog))

  yield* git(project, ['init', '--quiet', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Seed'])

  const head = yield* git(project, ['rev-parse', 'HEAD'])

  yield* createBranch(project, 'refs/heads/fix/answer', head, token)

  yield* git(project, ['worktree', 'add', cwd, branch])

  const id = yield* threads.create({
    cwd,
    project,
    automaticBranch: { branch, head, token },
    systemPrompt: '',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  })

  const services = yield* Layer.build(
    worktreeReclaimLayer(() => root).pipe(Layer.provide([catalog, BunServices.layer])),
  )

  const reclaim = Layer.succeedContext(services)
  const { recovery } = Context.get(services, WorktreeReclaim)

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'ask-color', {
          questions: [{ question: 'Which color?' }],
        }),
        responseEnded('ToolUse'),
      ),
    () => Stream.make(assistantText('Received.'), responseEnded()),
  ])

  const execution = threadExecutionLayer(
    database,
    () => provider.layer,
    catalog,
    directory,
    undefined,
    undefined,
    undefined,
    undefined,
    recovery,
  ).pipe(Layer.provide(BunServices.layer))

  const runtime = yield* Layer.build(execution)
  const follow = Context.get(runtime, ThreadExecution).follow({ id, after: 0, resume: false })

  const { url } = yield* serveWorkspace({
    port: 0,
    token: access,
    workspace: localWorkspace(database),
    folders: localProjectFolders([]).pipe(Layer.provide([catalog, BunServices.layer])),
    execution: Layer.succeedContext(runtime),
    maintenance: WorkspaceMaintenance.layer(database).pipe(
      Layer.provide([catalog, reclaim, BunServices.layer]),
    ),
  })

  const rpc = yield* workspaceClient(url)

  const thread = { ...Option.getOrThrow(yield* threads.find(id)), id }

  return { fs, database, project, cwd, root, recovery, id, thread, threads, provider, rpc, follow }
})

test('an answer restores the owned checkout and a repeated input returns one receipt', async () => {
  await run(
    Effect.gen(function* () {
      const { rpc, id, cwd, project, database, provider, follow } = yield* fixture

      yield* rpc.SubmitThreadInput({ id, text: 'Ask for a color', inputId: InputId.make('prompt') })

      yield* follow.pipe(Stream.runDrain)

      expect((yield* rpc.GetThread({ id })).pendingQuestion?.toolCallId).toBe(
        ToolCallId.make('ask-color'),
      )

      yield* git(project, ['worktree', 'remove', cwd])

      expect((yield* rpc.GetCheckout({ id })).failure).toBe('WorktreeMissing')

      const request = {
        id,
        text: 'Which color?\nOwn answer: "green"',
        inputId: InputId.make('answer'),
        answer: {
          toolCallId: ToolCallId.make('ask-color'),
          reply: {
            _tag: 'Answered' as const,
            answers: [{ choices: [], text: 'green' }],
          },
        },
      }

      expect(yield* rpc.SubmitThreadInput(request)).toBe(InputId.make('answer'))

      yield* follow.pipe(Stream.runDrain)

      expect(yield* rpc.SubmitThreadInput(request)).toBe(InputId.make('answer'))
      expect(yield* git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/answer')
      expect(provider.requests).toHaveLength(2)

      const events = yield* savedEvents(database, id)

      expect(events.filter((event) => event._tag === 'QuestionAnswered')).toHaveLength(1)
      expect((yield* rpc.GetStorage()).events.map((event) => event.action)).toEqual(['Restored'])
    }),
  )
})

test('concurrent recoveries restore once and reconnect follows the verified moved checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, threads, rpc, id, cwd, root, project, recovery, thread } = yield* fixture
      const alternate = join(root, 'moved')

      yield* git(project, ['worktree', 'remove', cwd])

      yield* Effect.all([recovery.ensure(thread), recovery.ensure(thread)], { concurrency: 2 })

      expect((yield* threads.storage.events).map((event) => event.action)).toEqual(['Restored'])

      yield* fs.rename(cwd, alternate)

      const review = yield* rpc.GetCheckout({ id })

      expect(review).toMatchObject({ failure: 'WorktreeConflict', alternate })

      yield* rpc.RepairCheckout({
        id,
        revision: review.revision,
        action: { _tag: 'Reconnect', path: alternate },
      })

      expect(yield* rpc.GetCheckout({ id })).toMatchObject({
        failure: null,
        path: alternate,
        branch: 'fix/answer',
      })

      expect((yield* rpc.GetThread({ id })).cwd).toBe(alternate)
      expect(yield* fs.exists(cwd)).toBe(false)
    }),
  )
})

test('a confirmed fetch reads only the named branch and leaves checkout for a second decision', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, rpc, cwd, project, root } = yield* fixture
      const source = join(root, 'publisher')

      yield* git(project, ['clone', '--quiet', '--local', project, source])

      yield* git(source, ['branch', 'fix/answer', 'main'])

      yield* git(source, ['branch', 'unrelated', 'main'])

      yield* git(project, ['remote', 'add', 'origin', source])

      yield* git(project, ['worktree', 'remove', cwd])

      yield* git(project, ['branch', '-D', 'fix/answer'])

      const before = yield* rpc.GetCheckout({ id })

      expect(before).toMatchObject({ failure: 'BranchMissing', fetchFrom: 'origin', remote: null })

      yield* rpc.RepairCheckout({ id, revision: before.revision, action: { _tag: 'Fetch' } })

      const after = yield* rpc.GetCheckout({ id })

      expect(after.remote).toBe('refs/remotes/origin/fix/answer')
      expect(yield* fs.exists(cwd)).toBe(false)
      expect(yield* git(project, ['branch', '-r', '--list', 'origin/unrelated'])).toBe('')

      yield* rpc.RepairCheckout({ id, revision: after.revision, action: { _tag: 'Remote' } })

      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('')
    }),
  )
})

test('a moved repository must match the saved directory before reconnect changes the project', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, id, rpc, project, recovery, thread, root, threads } = yield* fixture
      const moved = join(root, 'moved-repository')
      const foreign = join(root, 'other-repository')

      yield* recovery.ensure(thread)

      yield* fs.rename(project, moved)

      yield* git(moved, ['init', '-q', foreign])

      const review = yield* rpc.GetCheckout({ id })

      expect(review.failure).toBe('RepositoryUnavailable')

      const reconnect = (path: string) =>
        rpc.RepairCheckout({
          id,
          revision: review.revision,
          action: { _tag: 'Reconnect', path },
        })

      expect(yield* reconnect(foreign).pipe(Effect.flip)).toMatchObject({
        reason: 'WorktreeConflict',
      })

      expect(Option.getOrThrow(yield* threads.find(id)).project).toBe(project)

      yield* reconnect(moved)

      expect(yield* rpc.GetCheckout({ id })).toMatchObject({ project: moved, failure: null })
    }),
  )
})
