import { ThreadGroup } from '@harness/contracts/coordination'
import type { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { groupMark } from './GroupMark.ts'
import { mentionChip, mentionChipClass } from './MentionChip.ts'
import { threadAnchor, ThreadTarget, ThreadTargets } from './ThreadLink.ts'
import type { PickThread } from './ThreadLink.ts'

const GroupMention = Html.component({
  name: 'GroupMention',
  props: Schema.Struct({ id: ThreadGroup.fields.id }),
  model: Schema.Struct({}),
  message: Schema.Never,
  reads: { targets: { provider: ThreadTargets, optional: true } },
}).make({
  init: () => ({}),
  update: {},
  parts: ({ props, reads: { targets } }) => ({ look: targets?.groups[props.id] ?? null }),
})

export const threadMention = <M>(
  h: Html.H<M>,
  key: string,
  id: ThreadId,
  pick: PickThread<M> | undefined,
  label: string,
) =>
  ThreadTarget(h, {
    key,
    props: { id },
    view: ({ from, target }) => {
      if (!pick || from === undefined || !target?.reachable) {
        return mentionChip(h, 'conversation', icon(h, 'thought'), label, target?.title)
      }

      return threadAnchor(h, id, pick({ id, from }))
        .class(mentionChipClass)
        .attrs({
          title: `${target.title} · ${target.label ?? threadStatusLabel[target.status]}`,
          'data-reference': 'conversation',
        })
        .children(threadStatus(h, target.status), h.span.children(label))
    },
  })

export const groupMention = <M>(h: Html.H<M>, key: string, id: string, label: string) =>
  GroupMention(h, {
    key,
    props: { id },
    view: ({ look }) => mentionChip(h, 'conversation', groupMark(h, look), label),
  })
