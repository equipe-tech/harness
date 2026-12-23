export const rowLimit = 1500

export type DiffSide = 'Before' | 'After'

export type DiffLine = { readonly number: number; readonly text: string }

export type DiffBlock =
  | {
      readonly _tag: 'Context'
      readonly before: ReadonlyArray<DiffLine>
      readonly after: ReadonlyArray<DiffLine>
    }
  | {
      readonly _tag: 'Change'
      readonly before: ReadonlyArray<DiffLine>
      readonly after: ReadonlyArray<DiffLine>
    }
  | { readonly _tag: 'Gap'; readonly label: string; readonly skipped: number }

type OpenBlock = {
  readonly _tag: 'Context' | 'Change'
  readonly before: Array<DiffLine>
  readonly after: Array<DiffLine>
}

const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/u

export const diffBlocks = (patch: string): ReadonlyArray<DiffBlock> => {
  const blocks: Array<DiffBlock> = []
  let open: OpenBlock | undefined
  let before = 0
  let after = 0

  const within = (tag: OpenBlock['_tag']) => {
    if (open?._tag !== tag) {
      open = { _tag: tag, before: [], after: [] }

      blocks.push(open)
    }

    return open
  }

  for (const line of patch.split('\n')) {
    const header = hunkHeader.exec(line)
    const text = line.slice(1)

    if (header !== null) {
      const start = Number(header[2])
      const skipped = Math.max(0, start - Math.max(1, after))

      before = Number(header[1])

      after = start

      open = undefined

      if (blocks.length > 0 || before > 1 || after > 1) {
        blocks.push({ _tag: 'Gap', label: header[3] ?? '', skipped })
      }
    } else if (line.startsWith('-')) {
      within('Change').before.push({ number: before++, text })
    } else if (line.startsWith('+')) {
      within('Change').after.push({ number: after++, text })
    } else if (line.startsWith(' ')) {
      const block = within('Context')

      block.before.push({ number: before++, text })

      block.after.push({ number: after++, text })
    }
  }

  return blocks
}

const sizeOf = (block: DiffBlock) =>
  block._tag === 'Gap' ? 1 : Math.max(block.before.length, block.after.length)

const sliced = (block: Exclude<DiffBlock, { _tag: 'Gap' }>, from: number, to?: number) => ({
  _tag: block._tag,
  before: block.before.slice(from, to),
  after: block.after.slice(from, to),
})

export const firstRows = (blocks: ReadonlyArray<DiffBlock>, limit: number) => {
  const shown: Array<DiffBlock> = []
  let room = limit
  let omitted = 0

  for (const block of blocks) {
    const size = sizeOf(block)

    if (size <= room) {
      shown.push(block)
    } else if (room > 0 && block._tag !== 'Gap') {
      shown.push(sliced(block, 0, room))
    }

    omitted += Math.max(0, size - room)

    room = Math.max(0, room - size)
  }

  return { shown, omitted }
}

export const splitAfter = (
  blocks: ReadonlyArray<DiffBlock>,
  side: DiffSide,
  line: number,
): readonly [ReadonlyArray<DiffBlock>, ReadonlyArray<DiffBlock>] => {
  const key = side === 'Before' ? 'before' : 'after'

  const index = blocks.findIndex(
    (block) => block._tag !== 'Gap' && block[key].some(({ number }) => number === line),
  )

  const block = blocks[index]

  if (block === undefined || block._tag === 'Gap') {
    return [blocks, []]
  }

  const cut = block[key].findIndex(({ number }) => number === line) + 1
  const rest = cut < sizeOf(block) ? [sliced(block, cut)] : []

  return [
    [...blocks.slice(0, index), sliced(block, 0, cut)],
    [...rest, ...blocks.slice(index + 1)],
  ]
}
