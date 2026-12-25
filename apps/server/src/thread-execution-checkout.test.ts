import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import { threadCatalogLayer, makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

test('a rejected reply releases the retained run for checkout repair and retry', () =>
  run(
    Effect.gen(function* () {
      const { fs, directory, database, cwd, id } = yield* threadProject
      const moved = join(yield* fs.realPath(directory), 'moved')

      const services = yield* Layer.build(
        worktreeReclaimLayer(() => join(directory, 'worktrees')).pipe(
          Layer.provideMerge(threadCatalogLayer(database)),
        ),
      )

      const provider = scriptedProvider([
        () => Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Pause.' })),
        () => Stream.make(assistantText('Resumed.'), responseEnded()),
      ])

      const catalog = Layer.succeedContext(services)

      const authority = yield* makeThreadAuthority

      const runtime = threadExecutionLayer(
        database,
        authority,
        () => provider.layer,
        catalog,
        directory,
        undefined,
        undefined,
        undefined,
        Context.get(services, WorktreeReclaim).recovery,
      )

      const context = yield* Layer.build(
        WorkspaceMaintenance.layer(authority).pipe(
          Layer.provideMerge(runtime),
          Layer.provide(catalog),
        ),
      )

      const execution = Context.get(context, ThreadExecution)
      const maintenance = Context.get(context, WorkspaceMaintenance)
      const settled = execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)
      const events = savedEvents(database, id)

      yield* execution.submit({ id, inputId: InputId.make('first'), text: 'Start.' })

      yield* settled

      const before = yield* events

      expect(before.at(-1)).toMatchObject({ _tag: 'RunPaused' })

      expect(yield* Effect.flip(authority.withOwnership(id, () => Effect.void))).toMatchObject({
        reason: 'Busy',
      })

      yield* fs.rename(cwd, moved)

      const reply = { id, inputId: InputId.make('reply'), text: 'Continue.' }

      expect(yield* Effect.flip(execution.submit(reply))).toMatchObject({
        reason: 'WorkingDirectoryMissing',
      })

      expect(yield* events).toEqual(before)

      const { revision } = yield* maintenance.inspect(id)

      yield* maintenance.repair({ id, revision, action: { _tag: 'Reconnect', path: moved } })

      expect(yield* execution.submit(reply)).toBe(reply.inputId)

      yield* settled

      expect((yield* events).at(-1)).toMatchObject({
        _tag: 'RunEnded',
        runId: provider.requestAt(0).runId,
      })
    }).pipe(Effect.provide(TestClock.layer())),
  ))
