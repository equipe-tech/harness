import type { GitHubRemote } from '@harness/contracts/github-links'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { Effect, RcMap, Semaphore } from 'effect'

import { gitHubCheckout, repositoryKey } from './checkout-refs.ts'
import type { ProjectFolders } from './project-folders.ts'

export const makeProjectPreparation = Effect.fnUntraced(function* (
  folders: ProjectFolders['Service'],
) {
  const turns = yield* RcMap.make({ lookup: (_key: string) => Semaphore.make(1) })

  return <A>(
    repository: GitHubRemote,
    register: Effect.Effect<A, WorkspaceError>,
    reuse: (project: ProjectChoice) => A,
  ) => {
    const key = repositoryKey(repository)

    const select = Effect.gen(function* () {
      const matches = yield* Effect.filter(
        yield* folders.list,
        ({ path }) => Effect.map(gitHubCheckout(path), (origin) => origin?.key === key),
        { concurrency: 8 },
      )

      if (matches.length > 1) {
        return yield* new WorkspaceError({ reason: 'AmbiguousProject' })
      }

      const [project] = matches

      return project ? reuse({ name: project.name, path: project.path }) : yield* register
    })

    return RcMap.get(turns, key).pipe(
      Effect.flatMap((turn) => turn.withPermit(select)),
      Effect.scoped,
    )
  }
})
