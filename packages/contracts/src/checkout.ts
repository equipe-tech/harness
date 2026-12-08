import { Schema } from 'effect'

export const Checkout = Schema.TaggedUnion({
  Current: {},
  Branch: { branch: Schema.NonEmptyString },
  NewWorktree: { base: Schema.NonEmptyString },
  Worktree: { path: Schema.NonEmptyString },
})

export type Checkout = typeof Checkout.Type

const PreviousWorktree = Schema.Struct({
  path: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.String),
})

export const ProjectCheckout = Schema.Struct({
  project: Schema.NonEmptyString,
  current: Schema.NullOr(Schema.String),
  branches: Schema.Array(Schema.NonEmptyString),
  worktrees: Schema.Array(PreviousWorktree),
})

export type ProjectCheckout = typeof ProjectCheckout.Type
