import type { Html } from 'effect/ui/html'

const titleOffsets = (title: string) => {
  const offsets: Array<{ start: number; end: number }> = []
  let start = 0

  for (const letter of title) {
    for (let i = 0; i < letter.toLowerCase().length; i += 1) {
      offsets.push({ start, end: start + letter.length })
    }

    start += letter.length
  }

  return offsets
}

const matchRanges = (title: string, query: string) => {
  const folded = title.toLowerCase()
  const offsets = folded.length === title.length ? [] : titleOffsets(title)
  const ranges: Array<{ start: number; end: number }> = []

  for (
    let index = folded.indexOf(query);
    index !== -1;
    index = folded.indexOf(query, index + query.length)
  ) {
    const start = offsets[index]?.start ?? index
    const end = offsets[index + query.length - 1]?.end ?? index + query.length

    const previous = ranges.at(-1)

    if (previous && previous.end > start) {
      previous.end = end
    } else {
      ranges.push({ start, end })
    }
  }

  return ranges
}

export const highlightedTitle = <M>(
  h: Html.H<M>,
  title: string,
  search: string | null | undefined,
) => {
  const query = search?.trim().toLowerCase()

  if (!query) {
    return title
  }

  const ranges = matchRanges(title, query)

  const pieces = ranges.flatMap(({ start, end }, i) => [
    title.slice(ranges[i - 1]?.end ?? 0, start),
    h.mark.children(title.slice(start, end)),
  ])

  return [...pieces, title.slice(ranges.at(-1)?.end ?? 0)]
}
