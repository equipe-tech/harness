import { ThreadGroup, ThreadGroupIcon } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import type { View } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { mentionChip, mentionChipClass } from './MentionChip.ts'
import { threadAnchor, ThreadTargetsProps } from './ThreadLink.ts'
import type { PickThread, ThreadLinks } from './ThreadLink.ts'

const MentionTargetsProps = Schema.Struct({
  ...ThreadTargetsProps.fields,
  groups: Schema.Record(Schema.String, ThreadGroupIcon),
})

const MentionTargets = Html.component({
  name: 'MentionTargets',
  props: MentionTargetsProps,
  model: Schema.Struct({}),
  message: Schema.Never,
  shares: { schema: MentionTargetsProps, value: ({ props }) => props },
}).make({
  init: () => ({}),
  update: {},
  parts: () => ({}),
})

const reads = { targets: { owner: MentionTargets, optional: true } } as const

const ThreadMention = Html.component({
  name: 'ThreadMention',
  props: Schema.Struct({ id: ThreadId }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads,
}).make({
  init: () => ({}),
  update: {},
  parts: ({ props, reads: { targets } }) => ({
    from: targets?.from,
    target: targets?.threads[props.id],
  }),
})

const GroupMention = Html.component({
  name: 'GroupMention',
  props: Schema.Struct({ id: ThreadGroup.fields.id }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads,
}).make({
  init: () => ({}),
  update: {},
  parts: ({ props, reads: { targets } }) => ({ glyph: targets?.groups[props.id] }),
})

const mentionedIds = new WeakMap<
  ThreadDetail['timeline'],
  { readonly threads: ReadonlySet<string>; readonly groups: ReadonlySet<string> }
>()

const idsIn = (timeline: ThreadDetail['timeline']) => {
  const known = mentionedIds.get(timeline)

  if (known !== undefined) {
    return known
  }

  const threads = new Set<string>()
  const groups = new Set<string>()

  for (const entry of timeline) {
    for (const { target } of entry._tag === 'Message' ? (entry.mentions ?? []) : []) {
      if (target._tag === 'Thread') {
        threads.add(target.thread)
      } else if (target._tag === 'Group') {
        groups.add(target.group)
      }
    }
  }

  const ids = { threads, groups }

  mentionedIds.set(timeline, ids)

  return ids
}

const picked = <A>(record: Readonly<Record<string, A>>, ids: ReadonlySet<string>) =>
  Object.fromEntries(
    [...ids].flatMap((id) => {
      const value = Object.hasOwn(record, id) ? record[id] : undefined

      return value === undefined ? [] : [[id, value] as const]
    }),
  )

export const mentionTargets = <M, R = never>(
  h: Html.H<M>,
  { id, timeline }: Pick<ThreadDetail, 'id' | 'timeline'>,
  links: ThreadLinks<M> | undefined,
  content: View.Content<M, R>,
) => {
  const ids = idsIn(timeline)

  return MentionTargets(h, {
    key: id,
    props: {
      from: links?.from ?? id,
      threads: picked(links?.threads ?? {}, ids.threads),
      groups: picked(links?.groups ?? {}, ids.groups),
    },
    view: () => content,
  })
}

export const threadMention = <M>(
  h: Html.H<M>,
  key: string,
  id: ThreadId,
  pick: PickThread<M> | undefined,
  label: string,
) =>
  ThreadMention(h, {
    key,
    props: { id },
    view: ({ from, target }) => {
      if (!pick || from === undefined || !target?.reachable) {
        return mentionChip(h, icon(h, 'thought'), label, target?.title)
      }

      return threadAnchor(h, id, pick({ id, from }))
        .class(mentionChipClass)
        .attr('title', `${target.title} · ${threadStatusLabel[target.status]}`)
        .children(threadStatus(h, target.status), h.span.children(label))
    },
  })

export const groupMention = <M>(h: Html.H<M>, key: string, id: string, label: string) =>
  GroupMention(h, {
    key,
    props: { id },
    view: ({ glyph }) => mentionChip(h, icon(h, glyph ?? 'folder'), label),
  })
