import { isAbsolute, relative, sep } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { FileSystem, Scope } from 'effect'

import { git } from './git-checkout.ts'
import { unavailable } from './workspace-unavailable.ts'

export const within = (root: string, path: string) => {
  const offset = relative(root, path)

  return offset !== '' && offset !== '..' && !offset.startsWith('..' + sep) && !isAbsolute(offset)
}

const contains = (root: string, path: string) => root === path || within(root, path)

type Access = { readonly cwd: string; readonly switching: boolean }

type Reservation = Effect.Effect<void, WorkspaceError, Scope.Scope>

export type CheckoutAccess = {
  readonly use: (cwd: string) => Reservation
  readonly reserveSwitch: (project: string, catalog: ThreadCatalog['Service']) => Reservation
}

export const makeCheckoutAccess = (fs: FileSystem.FileSystem) => {
  const active = new Map<string, { count: number }>()
  const switches = new Set<string>()

  const acquire = <E>({ cwd, switching }: Access, conflict: (reason: 'OpenRun' | 'Busy') => E) =>
    Effect.suspend(() => {
      if (switching) {
        for (const directory of active.keys()) {
          if (contains(cwd, directory)) {
            return Effect.fail(conflict('OpenRun'))
          }
        }
      }

      for (const root of switches) {
        if (contains(root, cwd)) {
          return Effect.fail(conflict('Busy'))
        }
      }

      let users = active.get(cwd)

      if (users) {
        users.count++
      } else {
        users = { count: 1 }

        active.set(cwd, users)
      }

      if (switching) {
        switches.add(cwd)
      }

      return Effect.succeed(() => {
        if (!users) {
          return
        }

        users.count--

        if (users.count === 0) {
          active.delete(cwd)

          if (switching) {
            switches.delete(cwd)
          }
        }

        users = undefined
      })
    })

  const reserve = (request: Access) =>
    Effect.acquireRelease(
      acquire(request, (reason) => new WorkspaceError({ reason })),
      (release) => Effect.sync(release),
    ).pipe(Effect.asVoid)

  const checkout: CheckoutAccess = {
    use: (cwd) =>
      fs.realPath(cwd).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })),
        Effect.flatMap((real) => reserve({ cwd: real, switching: false })),
      ),
    reserveSwitch: (project, catalog) =>
      Effect.gen(function* () {
        const root = yield* git(project, ['rev-parse', '--show-toplevel']).pipe(
          Effect.flatMap((path) => fs.realPath(path)),
          Effect.mapError(unavailable),
        )

        yield* reserve({ cwd: root, switching: true })

        const directories = yield* catalog.openRunDirectories.pipe(Effect.mapError(unavailable))

        for (const cwd of directories) {
          const inCheckout =
            contains(root, cwd) ||
            (yield* fs.realPath(cwd).pipe(
              Effect.map((real) => contains(root, real)),
              Effect.catchIf(
                (error) => error.reason._tag === 'NotFound',
                () => Effect.succeed(false),
              ),
              Effect.mapError(unavailable),
            ))

          if (inCheckout) {
            return yield* new WorkspaceError({ reason: 'OpenRun' })
          }
        }
      }),
  }

  const reserveCommand = (cwd: string) =>
    acquire(
      { cwd, switching: false },
      () => new ToolFailure({ message: 'Cannot start command during a branch switch.' }),
    )

  return { checkout, reserveCommand }
}
