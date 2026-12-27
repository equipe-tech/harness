import type { ThreadGroupIcon } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { threadHref } from '../thread-reference-links.ts'

export const ThreadTargetsProps = Schema.Struct({
  from: ThreadId,
  threads: Schema.Record(
    Schema.String,
    Schema.Struct({
      title: Schema.String,
      status: ThreadSummary.fields.status,
      archived: Schema.Boolean,
      reachable: Schema.Boolean,
    }),
  ),
})

export type PickThread<M> = (link: { readonly id: ThreadId; readonly from: ThreadId }) => M

export type ThreadLinks<M> = typeof ThreadTargetsProps.Type & {
  readonly pick: PickThread<M>
  readonly groups?: Readonly<Record<string, ThreadGroupIcon>>
}

export const ThreadTargets = Html.component({
  name: 'ThreadTargets',
  props: ThreadTargetsProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  shares: { schema: ThreadTargetsProps, value: ({ props }) => props },
}).make({
  init: () => ({}),
  update: {},
  parts: () => ({}),
})

const ThreadTarget = Html.component({
  name: 'ThreadTarget',
  props: Schema.Struct({ id: ThreadId }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { targets: { owner: ThreadTargets, optional: true } },
}).make({
  init: () => ({}),
  update: {},
  parts: ({ props, reads: { targets } }) => ({
    from: targets?.from,
    target: targets?.threads[props.id],
  }),
})

export const threadAnchor = <M>(h: Html.H<M>, id: ThreadId, picked: M) =>
  h.a
    .attr('href', threadHref(id))
    .on(
      'click',
      ({ button, ctrl, meta, shift, alt }) =>
        button === 0 && !ctrl && !meta && !shift && !alt ? picked : undefined,
      { preventDefault: true },
    )

export const threadChip = <M, R = never>(
  h: Html.H<M>,
  key: string,
  id: ThreadId,
  pick: PickThread<M> | undefined,
  content: View.Input<M, R>,
) =>
  ThreadTarget(h, {
    key,
    props: { id },
    view: ({ from, target }) => {
      if (!pick || from === undefined || !target?.reachable) {
        return h.span.attr('title', target?.title).children(content)
      }

      return threadAnchor(h, id, pick({ id, from }))
        .class('reference-chip thread-chip')
        .attr('title', `${target.title} · ${threadStatusLabel[target.status]}`)
        .children(threadStatus(h, target.status), h.span.class('truncate').children(content))
    },
  })
