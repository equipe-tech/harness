import type { ThreadId } from '@harness/contracts/ids'
import { startupSteps } from '@harness/contracts/thread-startup'
import type { StartupProgress, StartupStep } from '@harness/contracts/thread-startup'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Clock, Effect } from 'effect'

import type { WorkspaceReader } from './workspace.ts'

export const makeStartupProgress = (changed: (id: ThreadId) => void) => {
  const starting = new Map<ThreadId, StartupProgress>()

  const save = (id: ThreadId, progress: StartupProgress) => {
    starting.set(id, progress)

    changed(id)
  }

  return {
    read: (id: ThreadId) => starting.get(id),
    begin: (id: ThreadId, { checkout }: CreateThread) =>
      Effect.map(Clock.currentTimeMillis, (startedAt) => {
        const [step] = startupSteps(checkout)

        if (step !== undefined) {
          save(id, { steps: [{ step, startedAt }] })
        }
      }),
    enter: (id: ThreadId | undefined, step: StartupStep) =>
      Effect.map(Clock.currentTimeMillis, (startedAt) => {
        const progress = id === undefined ? undefined : starting.get(id)

        if (id !== undefined && progress !== undefined) {
          save(id, { steps: [...progress.steps, { step, startedAt }] })
        }
      }),
    fail: (id: ThreadId) =>
      Effect.map(Clock.currentTimeMillis, (endedAt) => {
        const progress = starting.get(id)

        if (progress !== undefined) {
          save(id, { ...progress, endedAt })
        }
      }),
    forget: (id: ThreadId) => {
      starting.delete(id)
    },
  }
}

type Reader = Pick<WorkspaceReader['Service'], 'revision' | 'readThread'>

export const withStartupProgress = <R extends Reader>(
  reader: R,
  { read }: Pick<ReturnType<typeof makeStartupProgress>, 'read'>,
) => {
  const reported = <S extends object>(id: ThreadId, startup: S) => {
    const progress = read(id)

    return progress === undefined ? startup : { ...startup, progress }
  }

  return {
    ...reader,
    revision: (id: ThreadId) =>
      Effect.map(reader.revision(id), (revision) =>
        revision.start === undefined
          ? revision
          : { ...revision, start: reported(id, revision.start) },
      ),
    readThread: (id: ThreadId) =>
      Effect.map(reader.readThread(id), (saved) =>
        saved.detail.startup === undefined
          ? saved
          : {
              ...saved,
              detail: { ...saved.detail, startup: reported(id, saved.detail.startup) },
            },
      ),
  }
}
