import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { withoutTargets } from './demoted-chips.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import type { StashedDraft, StashPlace } from './stashed-draft.ts'

type Destination = {
  readonly project: string | null
  readonly workers: ReadonlyArray<ThreadId>
}

const isProjectTarget = ChipTarget.isAnyOf(['File', 'Thread', 'Group'])

export const mentionsProject = ({ mentions }: MessageDraft) =>
  mentions.some(({ target }) => isProjectTarget(target))

const isWorker = ChipTarget.is('Worker')

const foreignTarget =
  (place: StashPlace, { project, workers }: Destination) =>
  (target: ChipTarget) =>
    isWorker(target)
      ? !workers.includes(target.thread)
      : isProjectTarget(target) && place.project !== project

export const placeRefusal = (
  { message, place }: StashedDraft,
  destination: Destination,
  threads: ReadonlyArray<Pick<ThreadSummary, 'id' | 'project'>>,
) => {
  const foreign = foreignTarget(place, destination)
  const targets = message.mentions.flatMap(({ target }) => (foreign(target) ? [target] : []))

  if (targets.some(isProjectTarget) && threads.some(({ project }) => project === place.project)) {
    return 'OtherProject'
  }

  return targets
    .filter(isWorker)
    .some((worker) =>
      [place.thread, worker.thread].every((id) => threads.some((row) => row.id === id)),
    )
    ? 'OtherThread'
    : undefined
}

export const placedDraft = (draft: StashedDraft, destination: Destination): StashedDraft => ({
  ...draft,
  message: withoutTargets(draft.message, foreignTarget(draft.place, destination)),
})
