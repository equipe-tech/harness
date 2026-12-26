import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  makeThreadRuntime,
  runtimeConfiguration,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { RuntimeLoop, SavedThread } from '@harness/thread-runtime/thread-runtime'
import { resolveStoredModelSettings } from '@harness/thread-runtime/thread-settings'
import { CommandSessions } from '@harness/tools/command-sessions'
import {
  Context,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  RcMap,
  ScopedCache,
  Tracer,
} from 'effect'
import type { Scope } from 'effect'

import { agentDefinitionsLayer } from './agent-definitions.ts'
import { makeCheckoutAccess } from './checkout-access.ts'
import { makeRemoteCommands, remoteReach } from './remote-commands.ts'
import { makeTaskWorktrees } from './task-worktrees.ts'

const invalidSettings = () => new WorkspaceError({ reason: 'InvalidSettings' })

export const makeThreadEnvironment = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  observe: RunObserver['Service'],
  home: string,
  runtimeLoop?: RuntimeLoop,
  catalog = threadCatalogLayer(database),
  coordination?: ThreadCoordination['Service'],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { checkout, reserveCommand } = makeCheckoutAccess(fs)
    const remoteCommands = makeRemoteCommands()

    const commands = CommandSessions.layerWithEnvironment(undefined, (cwd, { cmd, threadId }) =>
      Effect.map(reserveCommand(cwd), (release) => () => {
        release()

        const reach = remoteReach(cmd)

        if (reach !== undefined) {
          remoteCommands.ended({ thread: threadId, cwd, reach })
        }
      }),
    )

    const tools = yield* Layer.build(workToolServices(database, commands))
    const sessions = Context.get(tools, CommandSessions)
    const worker = Context.add(tools, RunObserver, observe)
    const taskWorktrees = yield* makeTaskWorktrees(database, catalog, home, sessions.closeThread)

    const delegates = Context.merge(
      worker,
      yield* Layer.build(
        Layer.merge(TaskDelegation.layer(undefined, taskWorktrees), agentDefinitionsLayer(home)),
      ),
    )

    const coordinator = coordination
      ? Context.add(delegates, ThreadCoordination, coordination)
      : delegates

    const build = yield* makeThreadRuntime(database, runtimeLoop)

    const directoryProviders = yield* RcMap.make({
      lookup: (cwd: string) =>
        Layer.build(providers(cwd)).pipe(
          Effect.updateContext(Context.omit(Tracer.ParentSpan)<Scope.Scope>),
        ),
    })

    const recent = yield* ScopedCache.makeWith({
      lookup: (cwd: string) => RcMap.get(directoryProviders, cwd).pipe(Effect.asVoid),
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    })

    const workingDirectory = (thread: SavedThread) =>
      fs.stat(thread.cwd).pipe(
        Effect.filterOrFail(({ type }) => type === 'Directory'),
        Effect.asVoid,
        Effect.mapError(() => new WorkspaceError({ reason: 'WorkingDirectoryMissing' })),
      )

    const runtime = (thread: SavedThread) =>
      Effect.gen(function* () {
        yield* checkout.use(thread.cwd)

        yield* workingDirectory(thread)

        const provider = yield* RcMap.get(directoryProviders, thread.cwd).pipe(
          Effect.tap(() => ScopedCache.get(recent, thread.cwd)),
          Effect.mapError(invalidSettings),
        )

        const selection = yield* resolveStoredModelSettings(thread).pipe(
          Effect.provideContext(provider),
          Effect.mapError(() => new WorkspaceError({ reason: 'ModelUnavailable' })),
        )

        const settings = runtimeConfiguration({ ...thread, ...selection })

        const services = thread.coordinator === null ? coordinator : worker

        const built = yield* build(thread.cwd, settings).pipe(
          Effect.provideContext(Context.merge(services, provider)),
        )

        return Context.merge(built, provider)
      })

    return {
      checkout,
      background: sessions.background,
      remoteCommands,
      workingDirectory,
      runtime,
      taskWorktrees,
      withIdleCheckout: sessions.withIdleCheckout,
      closeCommandSessions: (ids: ReadonlyArray<ThreadId>) =>
        Effect.forEach(ids, sessions.closeThread, { discard: true }),
    }
  })
