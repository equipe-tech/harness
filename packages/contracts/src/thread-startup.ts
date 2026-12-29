import { Schema } from 'effect'

import type { Checkout } from './checkout.ts'

export const StartupStep = Schema.Literals(['Project', 'Fetch', 'Checkout', 'Agent'])

export type StartupStep = typeof StartupStep.Type

export const StartupProgress = Schema.Struct({
  steps: Schema.Array(Schema.Struct({ step: StartupStep, startedAt: Schema.Natural })),
  endedAt: Schema.optionalKey(Schema.Natural),
})

export type StartupProgress = typeof StartupProgress.Type

export const startupSteps = (checkout: Checkout): ReadonlyArray<StartupStep> => {
  switch (checkout._tag) {
    case 'NewWorktree':
      return checkout.fromRemote === true
        ? ['Project', 'Fetch', 'Checkout', 'Agent']
        : ['Project', 'Checkout', 'Agent']
    case 'BranchWorktree':
      return ['Project', 'Fetch', 'Checkout', 'Agent']
    default:
      return []
  }
}
