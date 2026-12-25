import type { ThreadId } from '@harness/contracts/ids'
import type { HttpClient } from 'effect/http'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { githubMarkdown } from '../github-markdown.ts'
import type { GitHubSegment } from '../github-markdown.ts'
import { messageMarkdown } from './MessageMarkdown.ts'

const segmentViews = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  segments: ReadonlyArray<GitHubSegment>,
): ReadonlyArray<View.Content<M, HttpClient.HttpClient>> =>
  segments.map((segment, index) => {
    const key = `${scope}-${index}`

    return segment._tag === 'Markdown'
      ? messageMarkdown(h, thread, key, segment.text, index, 'GitHub')
      : h.details
          .class('environment-disclosure page-details')
          .attr('open', segment.open ? '' : undefined)
          .children(
            h.summary.children(icon(h, 'chevronRight'), h.span.children(segment.summary)),
            h.div
              .class('page-details-body')
              .children(segmentViews(h, thread, key, segment.segments)),
          )
  })

const githubBody = <M>(h: Html.H<M>, thread: ThreadId, scope: string, text: string) =>
  h.div.class('page-markdown').children(segmentViews(h, thread, scope, githubMarkdown(text)))

export const remarkBody = <M>(h: Html.H<M>, thread: ThreadId, scope: string, text: string) =>
  h.div.children(h.lazy(githubBody<M>, thread, scope, text))
