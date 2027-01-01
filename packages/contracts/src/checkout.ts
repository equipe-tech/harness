import { Schema } from 'effect'

import { GitHubRemote } from './github-links.ts'

const BranchName = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.isPattern(/^[^ ~^:?*[\\\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+$/u),
  Schema.makeFilter(
    (name: string) =>
      !name.startsWith('-') &&
      name !== '@' &&
      name !== 'HEAD' &&
      !name.endsWith('.') &&
      !name.includes('..') &&
      !name.includes('@{') &&
      name
        .split('/')
        .every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock')),
  ),
)

export const Checkout = Schema.TaggedUnion({
  Current: {},
  Branch: { branch: Schema.NonEmptyString },
  NewWorktree: {
    base: Schema.NonEmptyString,
    name: Schema.optionalKey(BranchName),
    fromRemote: Schema.optionalKey(Schema.Boolean),
    source: Schema.optionalKey(
      Schema.Struct({ remote: Schema.NonEmptyString, branch: Schema.NonEmptyString }),
    ),
  },
  Worktree: { path: Schema.NonEmptyString },
  BranchWorktree: { branch: BranchName, repository: Schema.optionalKey(GitHubRemote) },
})

export type Checkout = typeof Checkout.Type

const PreviousWorktree = Schema.Struct({
  path: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.String),
})

export const ProjectCheckout = Schema.Struct({
  remoteProject: Schema.optionalKey(GitHubRemote),
  project: Schema.NonEmptyString,
  current: Schema.NullOr(Schema.String),
  branches: Schema.Array(Schema.NonEmptyString),
  defaultBranch: Schema.optionalKey(Schema.NonEmptyString),
  remoteBases: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  worktrees: Schema.Array(PreviousWorktree),
})

export type ProjectCheckout = typeof ProjectCheckout.Type
