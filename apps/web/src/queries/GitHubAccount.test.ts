import { expect, test } from 'bun:test'

import { GitHubStatus } from '@harness/contracts/github-connection'
import { WorkspaceError, WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { RpcGroup } from 'effect/rpc'
import { Query } from 'effect/ui'

import { workspaceHttp } from '../workspace-rpc.test-utils.ts'
import { WorkspaceClient } from '../workspace/services/WorkspaceClient.ts'
import { GetGitHubStatus } from './GetGitHubStatus.ts'
import { ListGitHubOrganizations } from './ListGitHubOrganizations.ts'
import { ListGitHubRepositories } from './ListGitHubRepositories.ts'

const github = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'GetGitHubStatus' ||
      rpc._tag === 'ListGitHubRepositories' ||
      rpc._tag === 'ListGitHubOrganizations',
  ),
)

const ana = GitHubStatus.cases.SignedIn.make({ login: 'ana', ready: true })
const ben = GitHubStatus.cases.SignedIn.make({ login: 'ben', ready: true })
const account = { login: 'ana' }
const recent = { ...account, page: 1, search: '' }

test('binds both lists to the selected login without making a follow-up status request', async () => {
  let current = ana
  let checks = 0
  const reads: Array<unknown> = []

  const visible = (request: { readonly login: string } | undefined) =>
    request?.login === current.login
      ? Effect.void
      : Effect.fail(new WorkspaceError({ reason: 'InvalidAccount' }))

  const client = WorkspaceClient.layer.pipe(
    Layer.provide(workspaceHttp(github)),
    Layer.provide(
      github.toLayer({
        GetGitHubStatus: () =>
          Effect.sync(() => {
            checks++

            return current
          }),
        ListGitHubRepositories: (request) => {
          reads.push(request)

          return visible(request).pipe(Effect.as({ listedAt: 123, repositories: [] }))
        },
        ListGitHubOrganizations: (request) => {
          reads.push(request)

          return visible(request).pipe(Effect.as(['private-team']))
        },
      }),
    ),
  )

  const layer = Layer.mergeAll(
    Query.layer(),
    GetGitHubStatus.layer,
    ListGitHubRepositories.layer,
    ListGitHubOrganizations.layer,
  ).pipe(Layer.provide(client))

  await Effect.gen(function* () {
    expect(yield* GetGitHubStatus.get({})).toEqual(ana)
    expect(yield* ListGitHubRepositories.get(recent)).toEqual({ listedAt: 123, repositories: [] })
    expect(yield* ListGitHubOrganizations.get(account)).toEqual(['private-team'])

    yield* ListGitHubRepositories.get(recent)

    yield* ListGitHubOrganizations.get(account)

    expect(reads).toEqual([{ login: 'ana', page: 1, search: '' }, { login: 'ana' }])
    expect(checks).toBe(1)

    current = ben

    expect(yield* GetGitHubStatus.get({})).toEqual(ben)

    expect((yield* ListGitHubRepositories.get(recent).pipe(Effect.flip)).reason).toBe(
      'InvalidAccount',
    )

    expect((yield* ListGitHubOrganizations.get(account).pipe(Effect.flip)).reason).toBe(
      'InvalidAccount',
    )
  }).pipe(Effect.provide(layer), Effect.runPromise)
})
