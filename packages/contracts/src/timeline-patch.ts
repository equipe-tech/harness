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

const entryKey = ({ _tag, sequence }: TimelineEntry) => `${_tag}:${sequence}`

const keepEntry = (
  at: number,
  before: TimelineEntry | undefined,
  after: TimelineEntry,
): ReadonlyArray<Edit> | undefined => {
  if (Equal.equals(before, after)) {
    return []
  }

  return before?._tag === 'Work' && after._tag === 'Work'
    ? [
        {
          _tag: 'Steps',
          entry: at,
          work: Struct.omit(after, ['_tag', 'steps']),
          ...changedRange(before.steps, after.steps),
        },
      ]
    : undefined
}

export const diffTimeline = (before: Timeline, after: Timeline): TimelinePatch => {
  if (before === after) {
    return []
  }

  const { at, remove, insert } = changedRange(before, after)
  const end = at + remove

  const positions = new Map(
    before.slice(at, end).map((entry, index) => [entryKey(entry), at + index]),
  )

  const edits: Array<Edit> = []
  let next = at
  let added: Array<TimelineEntry> = []

  const replaceUntil = (index: number) => {
    if (index > next || added.length > 0) {
      edits.push({ _tag: 'Entries', at: next, remove: index - next, insert: added })
    }

    added = []
  }

  for (const entry of insert) {
    const index = positions.get(entryKey(entry)) ?? -1
    const kept = index < next ? undefined : keepEntry(index, before[index], entry)

    if (kept) {
      replaceUntil(index)

      edits.push(...kept)

      next = index + 1
    } else {
      added.push(entry)
    }
  }

  replaceUntil(end)

  return edits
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
