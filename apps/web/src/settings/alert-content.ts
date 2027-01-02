import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { runStopReasons } from '../workspace/run-stop.ts'
import { NotificationContent } from './preferences.ts'

export const AlertContent = Schema.Struct({
  status: Schema.Literals(['Done', 'Failed', 'Waiting']),
  alert: ThreadSummary.fields.alert,
  title: Schema.String,
  projectName: Schema.String,
  provider: ThreadSummary.fields.provider,
  level: NotificationContent,
})

type AlertContent = typeof AlertContent.Type

type Failure = Extract<NonNullable<AlertContent['alert']>, { kind: 'Failed' }>

const failureLabel = (failure: Failure) => {
  if (failure.reason === 'RunActivityUnavailable') {
    return 'Could not check run activity'
  }

  return failure.paused ? 'Run paused' : 'Run failed'
}

const failureDetail = ({ reason, teamLimit }: Failure, provider: AlertContent['provider']) => {
  if (teamLimit) {
    return `Your ${provider} account reached the team limit of ${teamLimit.percent}%.`
  }

  switch (reason) {
    case 'RunActivityUnavailable':
      return undefined
    case 'RunInterrupted':
      return 'The run stopped before it finished.'
    case 'UsageLimitReached':
      return `${provider} reached its usage limit.`
    default:
      return runStopReasons[reason].replace('The provider', provider)
  }
}

const labels = { Done: 'Completed', Waiting: 'Answer needed', Failed: 'Run failed' }
const tones = { Done: 'success', Waiting: 'warning', Failed: 'error' }

export const alertDetail = (
  { alert, provider }: Pick<AlertContent, 'alert' | 'provider'>,
  excerpt: string | null,
) => {
  if (alert?.kind === 'Failed') {
    return failureDetail(alert, provider)
  }

  if (alert?.kind === 'Waiting' && alert.count > 1) {
    return excerpt ? `${excerpt} (+${alert.count - 1} more)` : `${alert.count} questions`
  }

  return excerpt
}

const labelText = (value: string) => value.replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()

export const alertText = (content: AlertContent, excerpt: string | null) => {
  const { alert, status, level, projectName, title } = content
  const event = alert?.kind === 'Failed' ? failureLabel(alert) : labels[status]
  const type = tones[status]

  if (level === 'Private') {
    return { type, title: 'Harness', description: event }
  }

  const context = level === 'Preview' ? alertDetail(content, excerpt) : undefined
  const project = labelText(projectName)

  return {
    type,
    title: `${event}: ${labelText(title) || 'Untitled thread'}`,
    description: context ? `${project} · ${context}` : project,
  }
}
