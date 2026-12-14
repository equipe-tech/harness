import type { GitHubStatus } from '@harness/contracts/github-connection'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'

type Status = AsyncResult.AsyncResult<GitHubStatus, WorkspaceError>

export const invalidAccount = (result: AsyncResult.AsyncResult<unknown, WorkspaceError>) =>
  Option.exists(AsyncResult.error(result), ({ reason }) => reason === 'InvalidAccount')

export const signedInLogin = (github: Status) =>
  AsyncResult.isSuccess(github) &&
  !github.waiting &&
  github.value._tag === 'SignedIn' &&
  github.value.ready
    ? github.value.login
    : undefined

export const accountArgs = (github: Status) => {
  const login = signedInLogin(github)

  return login === undefined ? [] : [{ login }]
}
