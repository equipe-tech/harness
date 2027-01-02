import { threadInputLength } from '@harness/contracts/workspace-rpc'

export type Chip<T> = { readonly start: number; readonly end: number; readonly target: T }

export type ChipText<T> = { readonly text: string; readonly mentions: ReadonlyArray<Chip<T>> }

export type TextRange = { readonly start: number; readonly end: number }

export type Selection = TextRange & { readonly direction: 'forward' | 'backward' | 'none' }

export type Edited<T> = {
  readonly value: ChipText<T>
  readonly caret: number
  readonly cut?: boolean
}

export type ChipLabel<T> = { readonly label: string; readonly target: T }

type TextEdit<T> = { readonly range: TextRange; readonly insert: ChipText<T> }

const noText = { text: '', mentions: [] }

export const caretAt = (offset: number): Selection => ({
  start: offset,
  end: offset,
  direction: 'none',
})

export const activeEnd = ({ start, end, direction }: Selection) =>
  caretAt(direction === 'backward' ? start : end)

const chipAround = <T>(value: ChipText<T>, offset: number) =>
  value.mentions.find(({ start, end }) => start < offset && offset < end)

const coveredRange = <T>(value: ChipText<T>, range: TextRange): TextRange => {
  if (range.start === range.end) {
    const chip = chipAround(value, range.start)

    return chip === undefined ? range : { start: chip.end, end: chip.end }
  }

  return value.mentions.reduce(
    (covered, chip) =>
      chip.start < covered.end && chip.end > covered.start
        ? { start: Math.min(covered.start, chip.start), end: Math.max(covered.end, chip.end) }
        : covered,
    range,
  )
}

export const isHighSurrogate = (text: string, index: number) => {
  const code = text.charCodeAt(index)

  return code >= 0xd8_00 && code <= 0xdb_ff
}

const fitted = <T>(insert: ChipText<T>, room: number): ChipText<T> => {
  if (insert.text.length <= room) {
    return insert
  }

  const cut = insert.mentions.find(({ end }) => end > room)
  const limit = Math.max(0, cut === undefined ? room : Math.min(room, cut.start))
  const keep = limit > 0 && isHighSurrogate(insert.text, limit - 1) ? limit - 1 : limit

  return {
    text: insert.text.slice(0, keep),
    mentions: insert.mentions.filter(({ end }) => end <= keep),
  }
}

const shifted = <T>(chip: Chip<T>, by: number): Chip<T> => ({
  ...chip,
  start: chip.start + by,
  end: chip.end + by,
})

export const slicedChips = <T>(value: ChipText<T>, { start, end }: TextRange): ChipText<T> => ({
  text: value.text.slice(start, end),
  mentions: value.mentions
    .filter((chip) => chip.start >= start && chip.end <= end)
    .map((chip) => shifted(chip, -start)),
})

export const applyEdit = <T>(
  value: ChipText<T>,
  range: TextRange,
  insert: ChipText<T> = noText,
): Edited<T> => {
  const { start, end } = coveredRange(value, range)
  const kept = fitted(insert, threadInputLength - (value.text.length - (end - start)))
  const delta = kept.text.length - (end - start)

  return {
    value: {
      text: value.text.slice(0, start) + kept.text + value.text.slice(end),
      mentions: [
        ...value.mentions.filter((chip) => chip.end <= start),
        ...kept.mentions.map((chip) => shifted(chip, start)),
        ...value.mentions.filter((chip) => chip.start >= end).map((chip) => shifted(chip, delta)),
      ],
    },
    caret: start + kept.text.length,
    ...(kept !== insert && { cut: true }),
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const nextStop = <T>(value: ChipText<T>, offset: number, direction: -1 | 1) => {
  if (direction < 0) {
    const chip = value.mentions.find(({ end }) => end === offset)

    return chip?.start ?? graphemes.segment(value.text).containing(offset - 1)?.index ?? 0
  }

  const chip = value.mentions.find(({ start }) => start === offset)
  const grapheme = graphemes.segment(value.text).containing(offset)

  return chip?.end ?? (grapheme === undefined ? offset : grapheme.index + grapheme.segment.length)
}

const snappedEnd = <T>(
  value: ChipText<T>,
  offset: number,
  previous: number | undefined,
  outward: 'start' | 'end',
) => {
  const chip = chipAround(value, offset)

  if (chip === undefined) {
    return offset
  }

  if (previous !== undefined && previous >= chip.end) {
    return chip.start
  }

  if (previous !== undefined && previous <= chip.start) {
    return chip.end
  }

  return chip[outward]
}

export const snappedSelection = <T>(
  value: ChipText<T>,
  selection: Selection,
  previous: Selection | undefined,
): Selection => {
  if (selection.start === selection.end) {
    const focus = previous?.direction === 'backward' ? previous.start : previous?.end

    return caretAt(snappedEnd(value, selection.start, focus, 'end'))
  }

  return {
    start: snappedEnd(value, selection.start, previous?.start, 'start'),
    end: snappedEnd(value, selection.end, previous?.end, 'end'),
    direction: selection.direction,
  }
}

const startsWithSpace = (text: string) => /^\s/u.test(text)

export const insertedChips = <T>(
  value: ChipText<T>,
  range: TextRange,
  chips: ReadonlyArray<ChipLabel<T>>,
  spaced = true,
): Edited<T> => {
  const { start, end } = coveredRange(value, range)

  const joins = !spaced || start === 0 || startsWithSpace(value.text.slice(start - 1, start))
  const before = joins ? '' : ' '

  const placed = chips.reduce<ChipText<T>>(
    (insert, { label, target }, index) => {
      const at = insert.text.length + (index === 0 ? 0 : 1)

      return {
        text: `${insert.text}${index === 0 ? '' : ' '}${label}`,
        mentions: [...insert.mentions, { start: at, end: at + label.length, target }],
      }
    },
    { text: before, mentions: [] },
  )

  const after = startsWithSpace(value.text.slice(end)) ? '' : ' '
  const insert = { ...placed, text: placed.text + after }
  const room = threadInputLength - (value.text.length - (end - start))

  return fitted(insert, room).mentions.length === 0
    ? { value, caret: end }
    : applyEdit(value, { start, end }, insert)
}

export const withoutChips = <T>(value: ChipText<T>, drop: (target: T) => boolean): ChipText<T> =>
  value.mentions
    .filter(({ target }) => drop(target))
    .reduceRight((current, chip) => applyEdit(current, chip).value, value)

export const restoredChips = <T>(
  current: ChipText<T>,
  restored: ChipText<T>,
  renewed: (target: T) => T | undefined,
): ChipText<T> => {
  const present = new Set(current.mentions.map(({ target }) => target))

  const renewals = new Map(
    restored.mentions.flatMap(({ target }) =>
      present.has(target) ? [] : [[target, renewed(target)] as const],
    ),
  )

  if (renewals.size === 0) {
    return restored
  }

  const kept = withoutChips(
    restored,
    (target) => renewals.has(target) && renewals.get(target) === undefined,
  )

  return {
    ...kept,
    mentions: kept.mentions.map((chip) => ({
      ...chip,
      target: renewals.get(chip.target) ?? chip.target,
    })),
  }
}

type Edge = { readonly near: number; readonly far: number }

type EdgePair = Edge & { readonly same: boolean }

const sameChip = <T>(first: Chip<T> | undefined, second: Chip<T> | undefined, by: number) =>
  first !== undefined &&
  second !== undefined &&
  first.start + by === second.start &&
  first.end + by === second.end &&
  first.target === second.target

const matchedLength = (length: number, pairs: ReadonlyArray<EdgePair>) => {
  for (const { near, far, same } of pairs) {
    if (near >= length) {
      return length
    }

    if (!same || far > length) {
      return near
    }
  }

  return length
}

const pairsFrom = <T>(
  before: ChipText<T>,
  after: ChipText<T>,
  at: (chips: ReadonlyArray<Chip<T>>, index: number) => Chip<T> | undefined,
  edge: (chip: Chip<T>, text: string) => Edge,
  by: number,
) =>
  Array.from(
    { length: Math.max(before.mentions.length, after.mentions.length) },
    (_, index): EdgePair => {
      const first = at(before.mentions, index)
      const second = at(after.mentions, index)
      const edges = [first && edge(first, before.text), second && edge(second, after.text)]

      return {
        near: Math.min(...edges.map((found) => found?.near ?? Number.POSITIVE_INFINITY)),
        far: Math.max(...edges.map((found) => found?.far ?? 0)),
        same: sameChip(first, second, by),
      }
    },
  )

const textMatch = (limit: number, same: (index: number) => boolean) => {
  let length = 0

  while (length < limit && same(length)) {
    length += 1
  }

  return length
}

const commonPrefix = <T>(before: ChipText<T>, after: ChipText<T>) =>
  matchedLength(
    textMatch(
      Math.min(before.text.length, after.text.length),
      (index) => before.text[index] === after.text[index],
    ),
    pairsFrom(
      before,
      after,
      (chips, index) => chips[index],
      ({ start, end }) => ({ near: start, far: end }),
      0,
    ),
  )

const commonSuffix = <T>(before: ChipText<T>, after: ChipText<T>, prefix: number) =>
  matchedLength(
    textMatch(
      Math.min(before.text.length, after.text.length) - prefix,
      (index) => before.text.at(-1 - index) === after.text.at(-1 - index),
    ),
    pairsFrom(
      before,
      after,
      (chips, index) => chips.at(-1 - index),
      ({ start, end }, text) => ({ near: text.length - end, far: text.length - start }),
      after.text.length - before.text.length,
    ),
  )

export const editBetween = <T>(before: ChipText<T>, after: ChipText<T>): TextEdit<T> => {
  const prefix = commonPrefix(before, after)
  const suffix = commonSuffix(before, after, prefix)
  const end = after.text.length - suffix

  return {
    range: { start: prefix, end: before.text.length - suffix },
    insert: slicedChips(after, { start: prefix, end }),
  }
}

export const mappedSelection = <T>(
  before: ChipText<T>,
  after: ChipText<T>,
  selection: Selection,
): Selection => {
  const { range, insert } = editBetween(before, after)

  const mapped = (offset: number) => {
    if (offset < range.start) {
      return offset
    }

    return offset > range.end
      ? offset + insert.text.length - (range.end - range.start)
      : range.start + insert.text.length
  }

  return { ...selection, start: mapped(selection.start), end: mapped(selection.end) }
}
