import { activePullRequest } from '@harness/contracts/pull-request'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'

import type { IconName } from '#components/Icon'

import type { Tone } from './pull-request-verdict.ts'

type MergeFact = { readonly tone: Tone; readonly icon: IconName; readonly text: string }

export const mergeFact = ({ pullRequest }: LinkedPullRequest): MergeFact | undefined => {
  if (!activePullRequest(pullRequest)) {
    return undefined
  }

  switch (pullRequest.merge) {
    case 'Conflict':
      return { tone: 'Failed', icon: 'alert', text: `Conflicts with ${pullRequest.base}` }
    case 'Behind':
      return { tone: 'Waiting', icon: 'alert', text: `Behind ${pullRequest.base}` }
    case 'Unknown':
      return { tone: 'Quiet', icon: 'circle', text: 'Checking mergeability' }
    default:
      return { tone: 'Ready', icon: 'circleCheck', text: 'Can merge without conflicts' }
  }
}

export const durationLabel = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
