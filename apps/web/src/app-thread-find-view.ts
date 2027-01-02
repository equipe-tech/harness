import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ThreadFind } from './workspace/components/ThreadFind.ts'
import { isWorker } from './workspace/thread-summary.ts'

export const findDisplay = ({ find, preferences }: AppModel, { id }: ThreadDetail) =>
  preferences.workDisplay === 'Zen' && find?.thread === id && find.searching
    ? 'Summary'
    : preferences.workDisplay

export const threadFindBar = (
  h: H,
  { find }: AppModel,
  thread: ThreadDetail,
  complete: boolean,
) => {
  const { id, timeline, streaming } = thread

  return (
    find?.thread === id &&
    ThreadFind(h, {
      key: `find-${id}`,
      props: {
        timeline,
        ...(streaming !== undefined && { streaming }),
        worker: isWorker(thread),
        complete,
        request: find.request,
      },
      onEmit: {
        Closed: () => AppMessage.ClosedThreadFind(),
        ChangedSearch: ({ searching }) => AppMessage.ChangedThreadFind({ searching }),
      },
    })
  )
}
