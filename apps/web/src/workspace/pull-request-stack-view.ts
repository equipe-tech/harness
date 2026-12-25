import { blockingLayer } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequestLayer,
  PullRequestStack,
} from '@harness/contracts/pull-request'

import { counted, listed } from './count-label.ts'
import { landingNumbers } from './pull-request-verdict.ts'
import type { Tone, Verdict } from './pull-request-verdict.ts'

type LayerStatus = { readonly tone: Tone; readonly text: string }

const behindBase: LayerStatus = { tone: 'Waiting', text: 'Behind base' }

const openStatus = ({ merge, checks, review, unresolved }: PullRequestLayer): LayerStatus => {
  if (merge === 'Conflict') {
    return { tone: 'Failed', text: 'Conflicts' }
  }

  if (checks === 'Failing') {
    return { tone: 'Failed', text: 'Checks failing' }
  }

  if (review === 'ChangesRequested') {
    return { tone: 'Waiting', text: 'Changes requested' }
  }

  if (unresolved > 0) {
    return { tone: 'Waiting', text: 'Unresolved comments' }
  }

  if (merge === 'Behind') {
    return behindBase
  }

  if (checks === 'Pending') {
    return { tone: 'Running', text: 'Checks running' }
  }

  return review === 'Required'
    ? { tone: 'Waiting', text: 'Review required' }
    : { tone: 'Ready', text: 'Ready' }
}

const ownStatus = (layer: PullRequestLayer): LayerStatus => {
  switch (layer.state) {
    case 'Draft':
      return { tone: 'Quiet', text: 'Draft' }
    case 'Merged':
      return { tone: 'Merged', text: 'Merged' }
    case 'Closed':
      return { tone: 'Failed', text: 'Closed' }
    default:
      return openStatus(layer)
  }
}

export const layerStatus = (
  { pullRequest, restack }: LinkedPullRequest,
  layer: PullRequestLayer,
): LayerStatus => {
  if (layer.number !== pullRequest.number) {
    return ownStatus(layer)
  }

  return restack === null ? { tone: 'Quiet', text: 'Viewing' } : behindBase
}

const blockerBelow = (stack: PullRequestStack | null, { number }: PullRequestLayer) => {
  const index = stack?.layers.findIndex((layer) => layer.number === number) ?? -1

  return stack === null || index < 0
    ? undefined
    : blockingLayer({ stack: { ...stack, position: index + 1 } })
}

export const listedStatus = (
  own: LinkedPullRequest | undefined,
  layer: PullRequestLayer,
  stack: PullRequestStack | null,
): LayerStatus => {
  const status = ownStatus(layer)

  if (own !== undefined && own.restack !== null && status.tone !== 'Failed') {
    return behindBase
  }

  const blocker = status.tone === 'Ready' ? blockerBelow(stack, layer) : undefined

  return blocker === undefined ? status : { tone: 'Waiting', text: `Blocked by #${blocker.number}` }
}

export const stackSummary = ({ pullRequest }: LinkedPullRequest, verdict: Verdict) => {
  const { stack } = pullRequest
  const [last] = verdict.steps.slice(-1)

  if (verdict.title !== null || stack === null) {
    return {
      tone: verdict.tone,
      title: verdict.title ?? 'Ready to merge',
      note: verdict.note,
      step: verdict.steps[0],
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
    step: last,
  }
}
