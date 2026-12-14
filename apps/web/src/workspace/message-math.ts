type MathPart =
  | string
  | { readonly tex: string; readonly display: boolean; readonly source: string }

interface Opening {
  readonly start: number
  readonly close: string
  readonly display: boolean
}

const opening = (text: string, start: number, marker: string): Opening | undefined => {
  switch (marker) {
    case '$':
      return /\S/u.test(text.charAt(start + 1)) ? { start, close: '$', display: false } : undefined
    case '$$':
      return { start, close: '$$', display: true }
    case String.raw`\(`:
      return { start, close: String.raw`\)`, display: false }
    case String.raw`\[`:
      return { start, close: String.raw`\]`, display: true }
    default:
      return undefined
  }
}

const closes = (text: string, index: number, marker: string, open: Opening) =>
  marker === open.close &&
  (marker !== '$' ||
    (/\S/u.test(text.charAt(index - 1)) && !/^\.?\d/u.test(text.slice(index + 1, index + 3))))

const isLiteral = (marker: string, open: Opening | undefined) =>
  marker === String.raw`\\` ||
  marker === String.raw`\$` ||
  (open?.display && /[\r\n]/u.test(marker))

export function mathParts(text: string): ReadonlyArray<MathPart> {
  const parts: Array<MathPart> = []
  let offset = 0
  let open: Opening | undefined

  for (const match of text.matchAll(/\\[\\$()[\]]|\$+|[\r\n]/gu)) {
    const marker = match[0]
    const index = match.index

    if (open && closes(text, index, marker, open)) {
      const end = index + marker.length
      const tex = text.slice(open.start + marker.length, index).trim()

      if (tex !== '') {
        if (offset < open.start) {
          parts.push(text.slice(offset, open.start))
        }

        parts.push({ tex, display: open.display, source: text.slice(open.start, end) })

        offset = end
      }

      open = undefined
    } else if (!isLiteral(marker, open)) {
      open = opening(text, index, marker)
    }
  }

  if (offset < text.length) {
    parts.push(text.slice(offset))
  }

  return parts
}
