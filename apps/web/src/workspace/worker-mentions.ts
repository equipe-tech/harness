import { workerMentionLabel } from '@harness/contracts/mention'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadStatusLabel } from '#components/ThreadStatus'

import type { ChipLabel } from './chip-text.ts'
import type { DrawerContent } from './components/ComposerDrawer.ts'
import { fileChip, fileDrawer } from './file-mentions.ts'
import type { FileSearch } from './file-mentions.ts'
import { ChipTarget } from './message-draft.ts'

const workerChip = (worker: ThreadSummary): ChipLabel<ChipTarget> => ({
  label: workerMentionLabel(worker.title),
  target: ChipTarget.Worker({ thread: worker.id, provider: worker.provider }),
})

const workerStatus = ({ status }: ThreadSummary) =>
  status === 'Waiting' ? 'waiting for the coordinator' : threadStatusLabel[status].toLowerCase()

const workerRows = <M>(
  workers: ReadonlyArray<ThreadSummary>,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
) =>
  workers.flatMap((worker) =>
    worker.title.toLowerCase().includes(query)
      ? [
          {
            key: `worker:${worker.id}`,
            icon: { provider: worker.provider },
            label: worker.title,
            description: `Worker of this thread, ${workerStatus(worker)}`,
            picked: picked(workerChip(worker)),
          },
        ]
      : [],
  )

export const mentionDrawer = <M>(
  files: FileSearch,
  workers: ReadonlyArray<ThreadSummary>,
  query: string,
  picked: (chip: ChipLabel<ChipTarget>) => M,
): DrawerContent<M> => {
  const content = fileDrawer(query, files, (path) => picked(fileChip(path)))

  if (workers.length === 0) {
    return content
  }

  const showStatus =
    content.searching === true || AsyncResult.isFailure(files) || content.groups.length === 0

  return {
    groups: [
      ...content.groups,
      { label: 'Agents', rows: workerRows(workers, query.toLowerCase(), picked) },
    ],
    empty: showStatus ? content.empty : 'No matching file or agent',
    ...(showStatus && { status: content.empty }),
    ...(content.searching && { searching: true }),
  }
}
