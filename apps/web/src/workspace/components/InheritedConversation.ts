import type { ThreadId } from '@harness/contracts/ids'
import type { InheritedConversation } from '@harness/contracts/thread-fork'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { conversationPages } from '../conversation-pages.ts'
import { RunFolds } from './RunFold.ts'
import { threadChip } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'
import { WorkViews } from './WorkBlock.ts'

type Segment = InheritedConversation[number]

const inheritedThread = (
  {
    runId: _run,
    pendingQuestion: _question,
    streaming: _streaming,
    quotaResume: _resume,
    waitingFor: _waiting,
    ...thread
  }: ThreadDetail,
  { thread: id, timeline }: Segment,
): ThreadDetail => ({ ...thread, id, timeline, status: 'Idle' })

const threadName = <M>(
  h: Html.H<M>,
  id: ThreadId,
  links: ThreadLinks<M> | undefined,
  missing: string,
) => threadChip(h, `origin-${id}`, id, links?.pick, links?.threads[id]?.title ?? missing)

const originLine = <M>(
  h: Html.H<M>,
  { thread, forked }: Pick<Segment, 'thread' | 'forked'>,
  links: ThreadLinks<M> | undefined,
  missing: string,
) =>
  h.p
    .key(`origin-${thread}`)
    .class('inherited-origin')
    .children(
      icon(h, forked ? 'fork' : 'thought'),
      h.span.children(forked ? 'Forked from' : 'Opened from a side chat of'),
      threadName(h, thread, links, missing),
    )

export const inheritedConversation = <M, R>(
  h: Html.H<M>,
  thread: ThreadDetail,
  segments: InheritedConversation | undefined,
  display: WorkDisplay,
  links: ThreadLinks<M> | undefined,
  rows: (thread: ThreadDetail, pages: ReturnType<typeof conversationPages>) => View.Content<M, R>,
) => {
  const { inherited } = thread

  if (inherited === undefined) {
    return undefined
  }

  const section = h.section
    .key('inherited')
    .class('inherited')
    .attrs({ 'aria-label': 'Inherited conversation', 'data-inherited': '' })

  if (segments === undefined || segments.length === 0) {
    return section.children(
      originLine(h, inherited, links, segments ? 'a deleted thread' : 'another thread'),
    )
  }

  return section.children(
    segments.map((segment) =>
      RunFolds(h, {
        key: `inherited-${segment.thread}`,
        view: ({ folds }) => {
          const detail = inheritedThread(thread, segment)

          return WorkViews(h, {
            key: `inherited-${segment.thread}`,
            view: () =>
              h.div.class('inherited').children(
                segment.earlier &&
                  h.p
                    .key('earlier')
                    .class('inherited-earlier')
                    .children(
                      'Earlier messages are in ',
                      threadName(h, segment.thread, links, 'another thread'),
                    ),
                rows(detail, conversationPages(detail, display, folds.choices)),
                originLine(h, segment, links, 'another thread'),
              ),
          })
        },
      }),
    ),
  )
}
