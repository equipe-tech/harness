import { Equal, Schema, Struct } from 'effect'

import { TimelineEntry } from './thread-timeline.ts'

const { _tag: _, steps: WorkSteps, ...workHead } = TimelineEntry.cases.Work.fields

const position = { at: Schema.Natural, remove: Schema.Natural }

export const TimelinePatch = Schema.Array(
  Schema.TaggedUnion({
    Entries: { ...position, insert: Schema.Array(TimelineEntry) },
    Steps: { ...position, entry: Schema.Natural, work: Schema.Struct(workHead), insert: WorkSteps },
  }),
)

export type TimelinePatch = typeof TimelinePatch.Type

type Timeline = ReadonlyArray<TimelineEntry>

type Edit = TimelinePatch[number]

type Splice<A> = {
  readonly at: number
  readonly remove: number
  readonly insert: ReadonlyArray<A>
}

const changedRange = <A>(before: ReadonlyArray<A>, after: ReadonlyArray<A>): Splice<A> => {
  const shorter = Math.min(before.length, after.length)
  let at = 0

  while (at < shorter && Equal.equals(before[at], after[at])) {
    at++
  }

  let kept = 0

  while (kept < shorter - at && Equal.equals(before.at(-1 - kept), after.at(-1 - kept))) {
    kept++
  }

  return { at, remove: before.length - at - kept, insert: after.slice(at, after.length - kept) }
}

const replaceEntry = (
  at: number,
  before: TimelineEntry | undefined,
  after: TimelineEntry,
): Edit => {
  if (before?._tag !== 'Work' || after._tag !== 'Work' || before.sequence !== after.sequence) {
    return { _tag: 'Entries', at, remove: 1, insert: [after] }
  }

  return {
    _tag: 'Steps',
    entry: at,
    work: Struct.omit(after, ['_tag', 'steps']),
    ...changedRange(before.steps, after.steps),
  }
}

export const diffTimeline = (before: Timeline, after: Timeline): TimelinePatch => {
  if (before === after) {
    return []
  }

  const { at, remove, insert } = changedRange(before, after)
  const replaced = Math.min(remove, insert.length)

  const edits = insert.slice(0, replaced).flatMap((entry, index) => {
    const previous = before[at + index]

    return Equal.equals(previous, entry) ? [] : [replaceEntry(at + index, previous, entry)]
  })

  return remove === insert.length
    ? edits
    : [
        ...edits,
        {
          _tag: 'Entries',
          at: at + replaced,
          remove: remove - replaced,
          insert: insert.slice(replaced),
        },
      ]
}

const applySplice = <A>(items: ReadonlyArray<A>, { at, remove, insert }: Splice<A>) =>
  at + remove > items.length
    ? undefined
    : [...items.slice(0, at), ...insert, ...items.slice(at + remove)]

const patchSteps = (entry: TimelineEntry | undefined, edit: Extract<Edit, { _tag: 'Steps' }>) => {
  if (entry?._tag !== 'Work' || entry.sequence !== edit.work.sequence) {
    return
  }

  const steps = applySplice(entry.steps, edit)

  return steps && [{ _tag: 'Work' as const, ...edit.work, steps }]
}

const replacement = (timeline: Timeline, edit: Edit) =>
  edit._tag === 'Steps'
    ? { at: edit.entry, end: edit.entry + 1, entries: patchSteps(timeline[edit.entry], edit) }
    : { at: edit.at, end: edit.at + edit.remove, entries: edit.insert }

export const patchTimeline = (timeline: Timeline, patch: TimelinePatch): Timeline | undefined => {
  if (patch.length === 0) {
    return timeline
  }

  const parts: Array<Timeline> = []
  let copied = 0

  for (const edit of patch) {
    const { at, end, entries } = replacement(timeline, edit)

    if (entries === undefined || at < copied || end > timeline.length) {
      return
    }

    parts.push(timeline.slice(copied, at), entries)

    copied = end
  }

  parts.push(timeline.slice(copied))

  return parts.flat()
}
