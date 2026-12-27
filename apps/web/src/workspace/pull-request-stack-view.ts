import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestLayer,
} from '@harness/contracts/pull-request'
import { pullRequestStatus, stackLayerStatus } from '@harness/contracts/pull-request-status'

import { counted, listed } from './count-label.ts'
import { restackLook, stateMark, statusLook } from './pull-request-label.ts'
import type { Tone } from './pull-request-label.ts'
import { landingNumbers, mergeStep } from './pull-request-verdict.ts'
import type { Verdict } from './pull-request-verdict.ts'

type LayerStatus = {
  readonly tone: Tone
  readonly text: string
  readonly mark: ReturnType<typeof stateMark>
}

export const listedStatus = (
  own: LinkedPullRequest | undefined,
  layer: PullRequestLayer,
  holder: PullRequest,
): LayerStatus => {
  const status =
    own === undefined ? stackLayerStatus(holder, layer) : pullRequestStatus(own.pullRequest)

  const { tone, text } =
    own !== undefined && own.restack !== null ? restackLook : statusLook(status)

  return { tone, text, mark: stateMark(own?.pullRequest.state ?? layer.state, status) }
}

export const layerStatus = (linked: LinkedPullRequest, layer: PullRequestLayer): LayerStatus => {
  const { pullRequest, restack } = linked

  if (layer.number !== pullRequest.number) {
    return listedStatus(undefined, layer, pullRequest)
  }

  const status = listedStatus(linked, layer, pullRequest)

  return restack === null ? { ...status, tone: 'Quiet', text: 'Viewing' } : status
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
