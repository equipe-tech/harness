import { Schema } from 'effect'

export const Checkout = Schema.TaggedUnion({
  Current: {},
  Branch: { branch: Schema.NonEmptyString },
  NewWorktree: { base: Schema.NonEmptyString },
  Worktree: { path: Schema.NonEmptyString },
})

export type Checkout = typeof Checkout.Type
