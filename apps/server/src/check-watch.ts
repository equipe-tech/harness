import type { CheckTarget, ThreadWatch, WatchOutcome } from '@harness/contracts/thread-watch'

const second = 1000
const longestDelay = 3600 * second
const brokenLimit = 5

export type CheckOutcome = { readonly exitCode?: number; readonly output: string }

export type LastCheck = CheckOutcome & { readonly at: number }

export const isBroken = ({ exitCode }: CheckOutcome) =>
  exitCode === undefined || exitCode === 126 || exitCode === 127

export const conclude = (
  { exitCode }: CheckOutcome,
  failures: number,
  expired: boolean,
): WatchOutcome['result'] | undefined => {
  if (exitCode === 0) {
    return 'met'
  }

  if (exitCode === 100) {
    return 'failed'
  }

  if (failures >= brokenLimit) {
    return 'broken'
  }

  return expired ? 'timedOut' : undefined
}

export const checkDelay = (
  { target, deadline }: ThreadWatch & { readonly target: CheckTarget },
  failures: number,
  now: number,
) => Math.min(target.interval * second * 2 ** failures, longestDelay, Math.max(deadline - now, 0))

export const checkLog = ({ command }: CheckTarget, last: LastCheck | undefined) =>
  [
    `$ ${command}`,
    ...(last
      ? [
          `Last check ${new Date(last.at).toISOString()}: ${last.exitCode === undefined ? 'could not run' : `exit ${last.exitCode}`}`,
          last.output,
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n')
