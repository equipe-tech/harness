import { PullRequestBadge } from '@harness/contracts/pull-request'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import type { ThreadExcerpt } from '../thread-excerpt.ts'
import { threadRowDetail } from '../thread-row-detail.ts'
import { lifecycleLabel } from '../thread-row-time.ts'
import { activityAge } from '../thread-summary.ts'
import { rowPullRequest } from './PullRequestMark.ts'

export const PreviewedThread = Schema.Struct({
  thread: ThreadSummary,
  badge: Schema.NullOr(PullRequestBadge),
})

type PreviewedThread = typeof PreviewedThread.Type

type Reading = ThreadExcerpt | null | 'Pending'

const placeholder = <M>(h: Html.H<M>) =>
  h.div.class('thread-preview-placeholder').children(h.span, h.span, h.span, h.span)

const lastWords = <M>(h: Html.H<M>, { prompt, answer, question }: ThreadExcerpt) => [
  prompt !== null && h.p.class('thread-preview-prompt').children(h.span.children(prompt)),
  question === null
    ? answer !== null && h.p.class('thread-preview-answer').children(answer)
    : h.p.class('thread-preview-question').children(question),
]

const hasWords = ({ prompt, answer, question }: ThreadExcerpt) =>
  (prompt ?? answer ?? question) !== null

const place = <M>(h: Html.H<M>, { projectName }: ThreadSummary, branch: string | null) =>
  h.div
    .class('thread-preview-facts')
    .children(
      icon(h, 'folder'),
      h.span.class('truncate thread-preview-project').children(projectName),
      branch !== null && [icon(h, 'branch'), h.span.class('truncate').children(branch)],
    )

const state = <M>(h: Html.H<M>, { thread, badge }: PreviewedThread, now: number | null) => {
  const { status, lastActivityAt } = thread

  return h.div
    .class('thread-preview-facts')
    .attr('data-status', status)
    .children(
      threadStatus(h, status),
      h.span
        .class('truncate thread-preview-state')
        .children(lifecycleLabel(thread) ?? threadRowDetail(thread, now) ?? threadStatusLabel.Idle),
      badge !== null && rowPullRequest(h, badge, true),
      now !== null &&
        lastActivityAt !== null &&
        h.span.class('thread-preview-age').children(`${activityAge(lastActivityAt, now)} ago`),
    )
}

const facts = <M>(
  h: Html.H<M>,
  shown: PreviewedThread,
  branch: string | null,
  now: number | null,
) =>
  h.div
    .class('thread-preview-footer')
    .children(place(h, shown.thread, branch), state(h, shown, now))

export const threadPreview = <M>(
  h: Html.H<M>,
  shown: PreviewedThread & { readonly clipped: boolean },
  reading: Reading,
  now: number | null,
) => {
  const title = h.p.class('thread-preview-title').children(shown.thread.title)

  if (reading === 'Pending') {
    return [shown.clipped && title, placeholder(h), facts(h, shown, null, now)]
  }

  const branch = reading?.branch ?? null

  return reading === null || !hasWords(reading)
    ? [title, facts(h, shown, branch, now)]
    : [
        shown.clipped && title,
        h.div.class('thread-preview-words').children(lastWords(h, reading)),
        facts(h, shown, branch, now),
      ]
}
