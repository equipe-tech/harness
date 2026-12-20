const distanceAt = (row: Uint16Array, position: number) => row[position] ?? Infinity

const differingRange = (query: string, candidate: string) => {
  let start = 0
  let end = query.length
  let last = candidate.length

  while (start < end && query.charCodeAt(start) === candidate.charCodeAt(start)) {
    start++
  }

  while (
    end > start &&
    last > start &&
    query.charCodeAt(end - 1) === candidate.charCodeAt(last - 1)
  ) {
    end--

    last--
  }

  return { start, rows: last - start, columns: end - start }
}

export const makeFileNameDistance = (query: string) => {
  const edits = Math.min(4, Math.max(1, Math.floor(query.length / 3)))
  const width = query.length + 2
  let prior = new Uint16Array(width)
  let previous = new Uint16Array(width)
  let current = new Uint16Array(width)

  const advance = (candidate: string, start: number, offset: number, low: number, high: number) => {
    const char = candidate.charCodeAt(start + offset - 1)
    const before = candidate.charCodeAt(start + offset - 2)
    let best = edits + 1

    current[low - 1] = low === 1 ? offset : edits + 1

    current[high + 1] = edits + 1

    for (let column = low; column <= high; column++) {
      const other = query.charCodeAt(start + column - 1)
      const cost = char === other ? 0 : 1

      const transposed =
        offset > 1 &&
        column > 1 &&
        before === other &&
        char === query.charCodeAt(start + column - 2)

      const value = Math.min(
        distanceAt(previous, column) + 1,
        distanceAt(current, column - 1) + 1,
        distanceAt(previous, column - 1) + cost,
        transposed ? distanceAt(prior, column - 2) + 1 : Infinity,
      )

      current[column] = value

      best = Math.min(value, best)
    }

    const scratch = prior

    prior = previous

    previous = current

    current = scratch

    return best
  }

  return (candidate: string) => {
    const delta = query.length - candidate.length

    if (Math.abs(delta) > edits) {
      return Infinity
    }

    const { start, columns, rows } = differingRange(query, candidate)

    if (columns === 0 || rows === 0) {
      return Math.max(columns, rows)
    }

    const insertions = Math.floor((edits + delta) / 2)
    const deletions = Math.floor((edits - delta) / 2)

    for (let index = 0; index <= insertions; index++) {
      previous[index] = index
    }

    previous[insertions + 1] = edits + 1

    for (let offset = 1; offset <= rows; offset++) {
      const low = Math.max(1, offset - deletions)
      const high = Math.min(columns, offset + insertions)

      if (advance(candidate, start, offset, low, high) > edits) {
        return Infinity
      }
    }

    const result = distanceAt(previous, columns)

    return result <= edits ? result : Infinity
  }
}
