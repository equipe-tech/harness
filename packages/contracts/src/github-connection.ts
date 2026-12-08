import { Schema } from 'effect'

export const GitHubStatus = Schema.TaggedUnion({
  Missing: {},
  SignedOut: {},
  SignedIn: { login: Schema.NonEmptyString, ready: Schema.Boolean },
})

export type GitHubStatus = typeof GitHubStatus.Type

export const GitHubSignIn = Schema.TaggedUnion({
  Prompted: { url: Schema.String, code: Schema.String },
  SignedIn: { login: Schema.NonEmptyString },
})

export type GitHubSignIn = typeof GitHubSignIn.Type
