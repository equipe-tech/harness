import type { Inheritance } from '@harness/agent-loop/parent-threads'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { InheritedConversation } from '@harness/contracts/thread-fork'
import type { TimelineEntry, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { projectWork } from './timeline.ts'

type Lineage = {
  readonly linkOf: (id: ThreadId) => Effect.Effect<Inheritance | null | undefined, WorkspaceError>
  readonly events: (
    id: ThreadId,
    through: number,
  ) => Effect.Effect<ReadonlyArray<ThreadEvent>, WorkspaceError>
}

type Segment = InheritedConversation[number]

const shownPrompts = 16

const isPrompt = (entry: TimelineEntry) =>
  entry._tag === 'Message' && entry.role !== 'Assistant' && entry.joined !== true

export const inheritedEvents = (events: ReadonlyArray<ThreadEvent>, through: number) =>
  events.slice(0, events.findLastIndex(({ sequence }) => sequence <= through) + 1)

const latestPrompts = (timeline: Segment['timeline'], limit: number) => {
  const prompts = timeline.flatMap((entry, index) => (isPrompt(entry) ? [index] : []))
  const start = prompts.length > limit ? (prompts.at(-limit) ?? 0) : 0

  return { shown: timeline.slice(start), prompts: prompts.length, cut: start > 0 }
}

export const inheritedConversation = Effect.fnUntraced(function* (
  { linkOf, events }: Lineage,
  id: ThreadId,
) {
  const segments: Array<Segment> = []
  let link = yield* linkOf(id)
  let room = shownPrompts

  while (link) {
    const { from, through, forked } = link
    const earlier = yield* linkOf(from)

    if (earlier === undefined) {
      break
    }

    const { timeline } = projectWork(inheritedEvents(yield* events(from, through), through))
    const accepted = timeline.filter((entry) => !('queued' in entry && entry.queued === true))
    const { shown, prompts, cut } = latestPrompts(accepted, room)

    room -= prompts

    const full = cut || (room <= 0 && earlier !== null)

    segments.unshift({
      thread: from,
      ...(forked && { forked }),
      ...(full && { earlier: true as const }),
      timeline: shown,
    })

    link = full ? null : earlier
  }

  return segments
})
