import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import { pullRequestStatus, stackLayerStatus } from '@harness/contracts/pull-request-status'

import { counted, listed } from './count-label.ts'
import { restackLook, statusLook } from './pull-request-label.ts'
import type { Tone } from './pull-request-label.ts'
import { landingNumbers, mergeStep } from './pull-request-verdict.ts'
import type { Verdict } from './pull-request-verdict.ts'

type LayerStatus = { readonly tone: Tone; readonly text: string }

export const listedStatus = (
  own: LinkedPullRequest | undefined,
  layer: PullRequestLayer,
  holder: PullRequest,
): LayerStatus => {
  if (own !== undefined && own.restack !== null) {
    return restackLook
  }

  return statusLook(
    own === undefined ? stackLayerStatus(holder, layer) : pullRequestStatus(own.pullRequest),
  )
}

export const layerStatus = (
  { pullRequest, restack }: LinkedPullRequest,
  layer: PullRequestLayer,
): LayerStatus => {
  if (layer.number !== pullRequest.number) {
    return listedStatus(undefined, layer, pullRequest)
  }

  return restack === null ? { tone: 'Quiet', text: 'Viewing' } : restackLook
}

export const stackSummary = ({ pullRequest }: LinkedPullRequest, verdict: Verdict) => {
  const { stack } = pullRequest
  const step = mergeStep(verdict) ?? verdict.steps[0]

  if (verdict.title !== null || stack === null) {
    return {
      tone: verdict.tone,
      title: verdict.title ?? 'Ready to merge',
      note: verdict.note,
      step,
    }
  }

  return {
    tone: verdict.tone,
    title: 'Ready to merge',
    note: [
      counted(stack.layers.length, 'pull request'),
      `targets ${stack.base}`,
      `merging here lands ${listed(landingNumbers(pullRequest))}`,
    ].join(' · '),
    step,
  }
}
