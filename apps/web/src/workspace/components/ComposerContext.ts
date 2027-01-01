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

export const composerContext = <M, R = never>(h: Html.H<M>, { place, run }: Context<M, R>) =>
  h.div
    .class('composer-context')
    .onMount(FitComposerContext())
    .children(
      h.div.class('composer-place').children(...place),
      h.div.class('composer-run').children(...run),
    )

export const contextFact = <M>(h: Html.H<M>, name: IconName, label: string, title = label) =>
  h.span
    .class('context-fact')
    .attr('title', title)
    .children(...contextLabel(h, name, label))

export type ChatPlace = Pick<ThreadSummary, 'project' | 'projectName'> &
  Pick<ThreadDetail, 'branch' | 'host'> & { readonly remote?: boolean | undefined }

export const placeContext = <M, R = never>(
  h: Html.H<M>,
  { project, projectName, branch, host, remote }: ChatPlace,
  model: View.Content<M, R> | undefined,
) =>
  composerContext(h, {
    place: [
      contextFact(h, 'folder', projectName, `${projectName} (${project})`).class('project-context'),
      branch !== undefined && contextFact(h, 'branch', branch),
    ],
    run: [
      model,
      host !== undefined &&
        contextFact(h, remote ? 'server' : 'screen', host).class('host-context'),
    ],
  })

export const threadContext = <M, R = never>(
  h: Html.H<M>,
  thread: ThreadDetail,
  model: View.Content<M, R>,
  remote?: boolean,
) =>
  isSideChat(thread)
    ? composerContext(h, { place: [], run: [model] })
    : placeContext(h, { ...thread, remote }, model)
