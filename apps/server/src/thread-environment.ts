import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  makeThreadLocks,
  makeThreadRuntime,
  runtimeConfiguration,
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
  Fiber,
  FileSystem,
  Layer,
  RcMap,
  Scope,
  ScopedCache,
  Tracer,
} from 'effect'

import { makeCheckoutAccess } from './checkout-access.ts'
import type { DirectoryInspection } from './checkout-access.ts'
import { makeRecentDirectories } from './recent-directories.ts'
import type { AttemptAdmission } from './thread-admission.ts'

const invalidSettings = () => new WorkspaceError({ reason: 'InvalidSettings' })

export const makeThreadEnvironment = <E>(
  database: string,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  observe: RunObserver['Service'],
  runtimeLoop?: RuntimeLoop,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scope = yield* Effect.scope
    const recentDirectories = makeRecentDirectories()

    const { checkout, inspectDirectory, useDirectory, reserveCommand } = makeCheckoutAccess(fs)
    const commands = CommandSessions.layerWithEnvironment(undefined, reserveCommand)
    const tools = yield* Layer.build(workToolServices(database, commands))
    const sessions = Context.get(tools, CommandSessions)
    const worker = Context.add(tools, RunObserver, observe)
    const coordinator = Context.merge(worker, yield* Layer.build(TaskDelegation.layer()))

    const { open, start } = yield* makeThreadRuntime(database, runtimeLoop)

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
        Effect.mapError(invalidSettings),
      )

    const inspect = (id: ThreadId) =>
      Effect.suspend(() => {
        const cwd = recentDirectories.find(id)

        return cwd === undefined
          ? Effect.succeed(undefined)
          : Effect.provideService(inspectDirectory(cwd), Scope.Scope, scope)
      })

    const prepare = (
      thread: SavedThread,
      admitted: AttemptAdmission['coverage'] | undefined,
      checked: Effect.Effect<void, WorkspaceError>,
    ) =>
      Effect.gen(function* () {
        const opened = yield* open(admitted)

        if (!(yield* RcMap.has(directoryProviders, thread.cwd))) {
          yield* checked
        }

        const provider = yield* RcMap.get(directoryProviders, thread.cwd).pipe(
          Effect.tap(() => ScopedCache.get(recent, thread.cwd)),
          Effect.mapError(invalidSettings),
        )

        const selection = yield* resolveStoredModelSettings(thread).pipe(
          Effect.provideContext(provider),
          Effect.mapError(invalidSettings),
        )

        const settings = runtimeConfiguration({ ...thread, ...selection })

        const services = thread.coordinator === null ? coordinator : worker

        const built = yield* start(opened, thread.cwd, settings).pipe(
          Effect.provideContext(Context.merge(services, provider)),
        )

        return Context.merge(built, provider)
      })

    const runtime = (
      thread: SavedThread,
      admitted?: AttemptAdmission['coverage'],
      inspection?: DirectoryInspection,
    ) =>
      Effect.gen(function* () {
        const checking = yield* Effect.forkScoped(useDirectory(thread.cwd, inspection), {
          startImmediately: true,
        })

        const checked = Fiber.join(checking)

        const prepared = yield* prepare(thread, admitted, checked).pipe(
          Effect.tapError(() => checked),
        )

        yield* checked

        return prepared
      })

    return {
      locks: yield* makeThreadLocks(database),
      checkout,
      background: sessions.background,
      workingDirectory,
      inspect,
      remember: recentDirectories.remember,
      runtime,
      withIdleCheckout: sessions.withIdleCheckout,
      closeCommandSessions: (ids: ReadonlyArray<ThreadId>) =>
        Effect.forEach(ids, sessions.closeThread, { discard: true }),
    }
  })
