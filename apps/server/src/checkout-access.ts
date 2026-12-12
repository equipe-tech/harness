import { isAbsolute, relative, sep } from 'node:path'

import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Scope } from 'effect'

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

export const makeCheckoutAccess = () => {
  const active = new Set<Access>()

  const acquire = (request: Access) =>
    Effect.suspend(() => {
      const access = { ...request }

      for (const other of active) {
        if (access.switching && contains(access.cwd, other.cwd)) {
          return Effect.fail(new WorkspaceError({ reason: 'OpenRun' }))
        }

        if (other.switching && contains(other.cwd, access.cwd)) {
          return Effect.fail(new WorkspaceError({ reason: 'Busy' }))
        }
      }

      active.add(access)

      return Effect.succeed(() => active.delete(access))
    })

  const reserve = (request: Access) =>
    Effect.acquireRelease(acquire(request), (release) => Effect.sync(release)).pipe(Effect.asVoid)

  const checkout: CheckoutAccess = {
    use: (cwd) => reserve({ cwd, switching: false }),
    reserveSwitch: (project, catalog) =>
      Effect.gen(function* () {
        const root = yield* git(project, ['rev-parse', '--show-toplevel']).pipe(
          Effect.mapError(unavailable),
        )

        yield* reserve({ cwd: root, switching: true })

        const users = yield* catalog.archives
          .worktreeUsers(root, root)
          .pipe(Effect.mapError(unavailable))

        for (const { id, cwd, archivedAt } of users) {
          if (archivedAt !== null || !contains(root, cwd)) {
            continue
          }

          yield* catalog
            .ensureSettingsEditable(id)
            .pipe(
              Effect.mapError((error) =>
                error._tag === 'ThreadSettingsOpenRun'
                  ? new WorkspaceError({ reason: 'OpenRun' })
                  : unavailable(),
              ),
            )
        }
      }),
  }

  const reserveCommand = (cwd: string) =>
    acquire({ cwd, switching: false }).pipe(
      Effect.mapError(
        () => new ToolFailure({ message: 'Cannot start command during a branch switch.' }),
      ),
    )

  return { checkout, reserveCommand }
}
