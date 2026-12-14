import { GitHubStatus } from '@harness/contracts/github-connection'
import type {
  CloneProgress,
  CloneRepository,
  GitHubRepository,
  GitHubRepositoryQuery,
  GitHubRepositoryList,
} from '@harness/contracts/github-repositories'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { Component } from 'effect/ui'

import { GetGitHubStatus } from '../../queries/GetGitHubStatus.ts'
import { GetProjectDefaults } from '../../queries/GetProjectDefaults.ts'
import { InspectProjectTarget } from '../../queries/InspectProjectTarget.ts'
import { ListGitHubOrganizations } from '../../queries/ListGitHubOrganizations.ts'
import { ListGitHubRepositories } from '../../queries/ListGitHubRepositories.ts'
import { ConnectGitHub } from '../../settings/github-connection.ts'
import { CheckProjectOrigin, RefreshGitHub, StartClone } from '../clone-commands.ts'
import { CloneRepositoryDialogNoDeps } from './CloneRepositoryDialog.ts'

const listedAt = Date.UTC(2026, 11, 9, 12)

export const receiving: CloneProgress = {
  _tag: 'Cloning',
  phase: 'Receiving objects',
  percent: 64,
  done: 8412,
  total: 13_140,
}

export const repository = (
  owner: string,
  name: string,
  project: GitHubRepository['project'] = null,
): GitHubRepository => ({
  owner,
  name,
  private: true,
  language: 'TypeScript',
  pushedAt: listedAt - 2 * 60 * 60 * 1000,
  project,
})

export const repositories = [
  repository('ana', 'ledger'),
  repository('equipe-tech', 'atlas', {
    name: 'atlas',
    path: '/home/ana/Workspaces/atlas',
    shown: '~/Workspaces/atlas',
  }),
  repository('equipe-tech', 'taken'),
]

export const dialog = (
  clone: (request: CloneRepository) => Stream.Stream<CloneProgress, WorkspaceError>,
  inspected: Array<string> = [],
  listed:
    | Effect.Effect<ReadonlyArray<GitHubRepository>>
    | ((
        query: GitHubRepositoryQuery,
      ) => Effect.Effect<GitHubRepositoryList, WorkspaceError>) = Effect.succeed(repositories),
  exists: (path: string) => boolean | Effect.Effect<boolean> = (path) => path.endsWith('/taken'),
  login: () => string = () => 'ana',
  checkOrigin: Effect.Effect<boolean> = Effect.succeed(true),
) =>
  CloneRepositoryDialogNoDeps.pipe(
    Component.provide(
      Layer.mergeAll(
        GetGitHubStatus.toLayer(
          Effect.succeed(() =>
            Effect.succeed(GitHubStatus.cases.SignedIn.make({ login: login(), ready: true })),
          ),
        ),
        GetProjectDefaults.toLayer(
          Effect.succeed(() => Effect.succeed({ host: 'studio', folder: '~/Workspaces' })),
        ),
        ListGitHubOrganizations.toLayer(Effect.succeed(() => Effect.succeed(['beyond-page-one']))),
        ListGitHubRepositories.toLayer(
          Effect.succeed((query) =>
            typeof listed === 'function'
              ? listed(query)
              : Effect.map(listed, (items) => ({ listedAt, repositories: items })),
          ),
        ),
        InspectProjectTarget.toLayer(
          Effect.succeed(({ path }) => {
            inspected.push(path)

            const result = path.endsWith('/pending') ? Effect.never : exists(path)

            return Effect.isEffect(result)
              ? Effect.map(result, (taken) => ({ shown: path, exists: taken }))
              : Effect.succeed({ shown: path, exists: result })
          }),
        ),
        ConnectGitHub.toLayer(Effect.succeed(() => Stream.never)),
        CheckProjectOrigin.toLayer(Effect.succeed(() => checkOrigin)),
        StartClone.toLayer(Effect.succeed(clone)),
        RefreshGitHub.layer,
      ),
    ),
  )
