import { Schema } from 'effect'
import { Rpc } from 'effect/rpc'

import { WorkspaceError } from './workspace-error.ts'

export const GitHubStatus = Schema.TaggedUnion({
  Missing: {},
  Outdated: { version: Schema.NonEmptyString, minimum: Schema.NonEmptyString },
  SignedOut: {},
  SignedIn: {
    login: Schema.NonEmptyString,
    ready: Schema.Boolean,
    missingScopes: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
    tokenVariable: Schema.optionalKey(Schema.NonEmptyString),
  },
})

export type GitHubStatus = typeof GitHubStatus.Type

export const GitHubSignIn = Schema.TaggedUnion({
  Prompted: { url: Schema.String, code: Schema.String },
  SignedIn: { login: Schema.NonEmptyString },
})

export type GitHubSignIn = typeof GitHubSignIn.Type

export const GitHubCli = Schema.Struct({
  state: Schema.Literals(['Missing', 'Outdated', 'Available', 'Current']),
  version: Schema.NullOr(Schema.NonEmptyString),
  minimum: Schema.NonEmptyString,
  latest: Schema.NullOr(Schema.NonEmptyString),
  homebrew: Schema.Boolean,
})

export type GitHubCli = typeof GitHubCli.Type

export const GitHubQuota = Schema.Struct({
  limit: Schema.Natural,
  remaining: Schema.Natural,
  resetsAt: Schema.Number,
})

export type GitHubQuota = typeof GitHubQuota.Type

export const GitHubUsage = Schema.Struct({ graphql: GitHubQuota, rest: GitHubQuota })

export type GitHubUsage = typeof GitHubUsage.Type

const reservedShare = 0.1

export const reservesQuota = ({ limit, remaining, resetsAt }: GitHubQuota, now: number) =>
  remaining < limit * reservedShare && resetsAt > now

export const gitHubRpcs = [
  Rpc.make('GetGitHubStatus', { success: GitHubStatus, error: WorkspaceError }),
  Rpc.make('GetGitHubCli', { success: GitHubCli, error: WorkspaceError }),
  Rpc.make('GetGitHubUsage', { success: GitHubUsage, error: WorkspaceError }),
] as const

export const gitHubLiveRpcs = [
  Rpc.make('ConnectGitHub', { success: GitHubSignIn, error: WorkspaceError, stream: true }),
  Rpc.make('GrantGitHubAccess', {
    payload: { login: Schema.NonEmptyString },
    success: GitHubSignIn,
    error: WorkspaceError,
    stream: true,
  }),
  Rpc.make('UpdateGitHubCli', { success: GitHubCli, error: WorkspaceError, stream: true }),
] as const
