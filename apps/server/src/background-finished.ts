import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

type BackgroundFinished = Extract<TimelineEntry, { _tag: 'BackgroundFinished' }>

export const backgroundFinished = ({
  sequence,
  background,
  lost,
}: Extract<ThreadEvent, { _tag: 'CommandSessionClosed' }>): ReadonlyArray<BackgroundFinished> => {
  const finished: Array<BackgroundFinished> = []

  if (lost && lost.completion !== 'silent') {
    finished.push({
      _tag: 'BackgroundFinished',
      sequence,
      name: lost.name,
      status: 'error',
      lost: true,
    })
  }

  if (background && background.completion !== 'silent') {
    const { name, status, exitCode } = background

    finished.push({
      _tag: 'BackgroundFinished',
      sequence,
      name,
      status,
      ...(exitCode !== undefined && { exitCode }),
    })
  }

  return finished
}
