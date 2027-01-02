import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

export const backgroundEntries = ({
  sequence,
  background,
  lost,
}: Extract<ThreadEvent, { _tag: 'CommandSessionClosed' }>): ReadonlyArray<
  Extract<TimelineEntry, { _tag: 'BackgroundFinished' }>
> => {
  const entries: Array<Extract<TimelineEntry, { _tag: 'BackgroundFinished' }>> = []

  if (lost && lost.completion !== 'silent') {
    entries.push({
      _tag: 'BackgroundFinished',
      sequence,
      name: lost.name,
      status: 'error',
      lost: true,
    })
  }

  if (background && background.completion !== 'silent') {
    const { name, status, exitCode } = background

    entries.push({
      _tag: 'BackgroundFinished',
      sequence,
      name,
      status,
      ...(exitCode !== undefined && { exitCode }),
    })
  }

  return entries
}
