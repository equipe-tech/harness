import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { attachContextFit } from '../composer-context-fit.ts'
import { isSideChat } from '../thread-summary.ts'

export const FitComposerContext = Mount.make('FitComposerContext', {}, (strip: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => attachContextFit(strip)),
    (detach) => Effect.sync(detach),
  ).pipe(Effect.as(Component.noop)),
)

export const contextLabel = <M>(h: Html.H<M>, name: IconName, label: string, detail?: string) => [
  icon(h, name),
  h.span.class('truncate').children(label),
  detail && h.span.class('context-detail').children(detail),
]

type Context<M, R> = {
  readonly place: View.Children<M, R>
  readonly run: View.Children<M, R>
}

const contextStrip = <M, R = never>(h: Html.H<M>, { place, run }: Context<M, R>) =>
  h.div
    .class('composer-context')
    .children(
      h.div.class('composer-place').children(...place),
      h.div.class('composer-run').children(...run),
    )

export const composerContext = <M, R = never>(h: Html.H<M>, context: Context<M, R>) =>
  contextStrip(h, context).onMount(FitComposerContext())

const fact = <M>(h: Html.H<M>, name: IconName, label: string, title = label) =>
  h.span
    .class('context-fact')
    .attr('title', title)
    .children(...contextLabel(h, name, label))

const projectFact = <M>(
  h: Html.H<M>,
  { projectName, project }: Pick<ThreadSummary, 'projectName' | 'project'>,
) => fact(h, 'folder', projectName, project).class('project-context')

export const pendingContext = <M>(h: Html.H<M>, thread: ThreadSummary | ThreadDetail | undefined) =>
  thread !== undefined &&
  h.div
    .key('pending-context')
    .class('composer-area')
    .children(
      contextStrip(h, {
        place: [
          projectFact(h, thread),
          'branch' in thread && thread.branch !== undefined && fact(h, 'branch', thread.branch),
        ],
        run: [],
      }),
    )

export const threadContext = <M, R = never>(
  h: Html.H<M>,
  thread: ThreadDetail,
  model: View.Content<M, R>,
) =>
  isSideChat(thread)
    ? composerContext(h, { place: [], run: [model] })
    : composerContext(h, {
        place: [
          projectFact(h, thread),
          thread.branch !== undefined && fact(h, 'branch', thread.branch),
        ],
        run: [
          model,
          thread.host !== undefined && fact(h, 'screen', thread.host).class('host-context'),
        ],
      })
