import { Data } from 'effect'

export type OAuthFailureReason =
  | 'Unavailable'
  | 'UnexpectedStatus'
  | 'InvalidResponse'
  | 'RequestTimeout'

export class SignedOut extends Data.TaggedError('SignedOut')<{
  readonly reason: 'NoCredential' | 'RefreshRejected'
}> {}

export class SignInFailed extends Data.TaggedError('SignInFailed')<{
  readonly reason: OAuthFailureReason | 'Rejected' | 'CallbackUnavailable' | 'Denied' | 'TimedOut'
}> {}

export class RefreshFailed extends Data.TaggedError('RefreshFailed')<{
  readonly reason: OAuthFailureReason
}> {}
