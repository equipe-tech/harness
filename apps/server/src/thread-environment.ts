import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  isWorker,
  makeThreadRuntime,
  runtimeConfiguration,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { RuntimeLoop, SavedThread } from '@harness/thread-runtime/thread-runtime'
import { resolveStoredModelSettings } from '@harness/thread-runtime/thread-settings'
import { CommandSessions } from '@harness/tools/command-sessions'
import { ThreadWatches } from '@harness/tools/watch-tool'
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
import type { CheckoutAccess } from './checkout-access.ts'
import { makeInheritanceSummaries } from './inheritance-summaries.ts'
import { makeRemoteCommands, remoteReach } from './remote-commands.ts'
import type { RemoteCommands } from './remote-commands.ts'
import { makeTaskWorktrees } from './task-worktrees.ts'
import { terminalThread } from './terminal-thread.ts'
import { makeThreadWatches } from './thread-watches.ts'
import type { WatchHost, WatchList } from './thread-watches.ts'
import { makeUserTerminals } from './user-terminals.ts'
import type { UserTerminals } from './user-terminals.ts'
import { readWorkerLimit } from './worker-limit-settings.ts'
import { invalidSettings, unavailable } from './workspace-unavailable.ts'
import { makeWorktreeCommands } from './worktree-commands.ts'

export type EnvironmentAccess = {
  readonly background?: CommandSessions['Service']['background']
  readonly watches?: WatchList
  readonly terminals?: UserTerminals
  readonly remoteCommands: RemoteCommands
  readonly checkout: CheckoutAccess
}

export const makeThreadEnvironment = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  observe: RunObserver['Service'],
  watchHost: WatchHost,
  home: string,
  runtimeLoop?: RuntimeLoop,
  catalog = threadCatalogLayer(database),
  coordination?: ThreadCoordination['Service'],
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { checkout, reserveCommand } = makeCheckoutAccess(fs)
    const remoteCommands = makeRemoteCommands()
    const worktreeCommands = makeWorktreeCommands()

    const commands = CommandSessions.layerWithEnvironment(undefined, (cwd, command) =>
      Effect.map(reserveCommand(cwd), (release) => () => {
        release()

        const reach = command && remoteReach(command.cmd)

        if (command && reach) {
          remoteCommands.ended({ thread: command.threadId, cwd, reach })
        }
      }),
    )

    const tools = yield* Layer.build(workToolServices(database, commands))
    const sessions = Context.get(tools, CommandSessions)
    const watches = yield* makeThreadWatches(database, sessions.check, watchHost)

    const observeRun: RunObserver['Service'] = (output) => {
      observe(output)

      if (output._tag === 'EventAppended') {
        watches.rooms.observe(output.threadId, output.event)
      }
    }

    const worker = Context.add(tools, RunObserver, observeRun)

    const taskWorktrees = yield* makeTaskWorktrees(database, catalog, home, sessions.closeThread)

    const workerLimit = readWorkerLimit(database).pipe(
      Effect.tapError((error) => Effect.logWarning('Could not read the worker limit', error)),
      Effect.mapError(
        () => new ToolFailure({ message: 'Could not read the worker limit. Try this call again.' }),
      ),
    )

    const delegates = Context.merge(
      worker,
      yield* Layer.build(
        Layer.merge(TaskDelegation.layer(workerLimit, taskWorktrees), agentDefinitionsLayer(home)),
      ),
    )

    const waits = Context.add(delegates, ThreadWatches, watches.service)

    const sideChat = coordination ? Context.add(waits, ThreadCoordination, coordination) : waits

    const coordinator = Context.add(sideChat, RunObserver, (output) => {
      observeRun(output)

      if (output._tag === 'EventAppended') {
        worktreeCommands.observe(output.threadId, output.event)
      }
    })

    const servicesOf = (thread: SavedThread) => {
      if (isWorker(thread)) {
        return worker
      }

      return thread.coordinator === null ? coordinator : sideChat
    }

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

    const terminals = yield* makeUserTerminals(
      (id) =>
        terminalThread(id).pipe(
          Effect.tap(workingDirectory),
          Effect.provide(catalog),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.mapError((error) => (error instanceof WorkspaceError ? error : unavailable())),
        ),
      sessions.environment,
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

        const built = yield* build(thread.cwd, settings).pipe(
          Effect.provideContext(Context.merge(servicesOf(thread), provider)),
        )

        return Context.merge(built, provider)
      })

    return {
      checkout,
      background: sessions.background,
      watches,
      terminals,
      remoteCommands,
      worktreeCommands,
      workingDirectory,
      runtime,
      taskWorktrees,
      summarizeInheritance: yield* makeInheritanceSummaries(database, tools),
      withIdleCheckout: sessions.withIdleCheckout,
      closeCommandSessions: (ids: ReadonlyArray<ThreadId>) =>
        Effect.forEach(ids, sessions.closeThread, { discard: true }).pipe(
          Effect.andThen(terminals.closeThreads(ids)),
          Effect.andThen(watches.restart(ids)),
          Effect.andThen(Effect.sync(() => ids.forEach(watchHost.settled))),
          Effect.andThen(Effect.sync(() => ids.forEach(worktreeCommands.forget))),
        ),
    }
  })
