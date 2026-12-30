import { delegatedWorkers } from '@harness/agent-loop/thread-status'
import { defaultWorkerName } from '@harness/agent-loop/worker-role'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { WorkerProfile } from '@harness/contracts/worker-profile'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

const delegatedProfile = ({
  worker: id,
  role,
  settings,
  lane,
}: Extract<ThreadEvent, { _tag: 'TaskDelegated' }>): WorkerProfile => ({
  id,
  name: role?.name ?? defaultWorkerName,
  ...(settings && { settings }),
  ...(lane && { lane }),
})

const workerProfiles = (history: ReadonlyArray<ThreadEvent>) => {
  const profiles = new Map<ThreadId, WorkerProfile>()

  for (const event of history) {
    if (event._tag !== 'TaskDelegated') {
      continue
    }

    const first = profiles.get(event.worker)

    profiles.set(
      event.worker,
      first ? { ...delegatedProfile(event), ...first } : delegatedProfile(event),
    )
  }

  return [...profiles.values()]
}

export const projectWorkers = (
  history: ReadonlyArray<ThreadEvent>,
): Pick<ThreadDetail, 'workers' | 'workerProfiles'> => {
  const workers = delegatedWorkers(history)

  return workers.length === 0 ? {} : { workers, workerProfiles: workerProfiles(history) }
}
