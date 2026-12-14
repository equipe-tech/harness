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
  (open?.display && /^[\r\n]/u.test(marker))

export function mathParts(
  text: string,
  destination?: (value: string) => string,
): ReadonlyArray<MathPart> {
  const tokens =
    /^[ >\t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ >\t]*\1[`~]*[\t ]*$|(?![\s\S]))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)|^(?<indent> {4}|\t)[^\n]*|\]\([\t ]*(?:<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)|https?:\/\/[^\s<>`]+|\\[\\$()[\]]|\$+|[\r\n]/gimu

  const parts: Array<MathPart> = []
  const pendingLinks: Array<RegExpExecArray> = []
  let offset = 0
  let open: Opening | undefined

  const appendProse = (end: number) => {
    let prose = ''

    for (const link of pendingLinks) {
      if (!destination || link.index >= end) {
        break
      }

      prose += text.slice(offset, link.index) + destination(link[0])

      offset = link.index + link[0].length
    }

    pendingLinks.length = 0

    prose += text.slice(offset, end)

    if (prose) {
      parts.push(prose)
    }
  }

  const appendFormula = ({ start, close, display }: Opening, index: number) => {
    const tex = text.slice(start + close.length, index).trim()

    if (tex !== '') {
      appendProse(start)

      parts.push({ tex, display, source: text.slice(start, tokens.lastIndex) })

      offset = tokens.lastIndex
    }
  }

  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const marker = match[0]
    const index = match.index
    const indent = match.groups?.indent

    if (indent && open?.display) {
      tokens.lastIndex = index + indent.length
    } else if (marker.startsWith('](')) {
      pendingLinks.push(match)
    } else if (open && closes(text, index, marker, open)) {
      appendFormula(open, index)

      open = undefined
    } else if (!isLiteral(marker, open)) {
      open = opening(text, index, marker)
    }
  }

  appendProse(text.length)

  return parts
}
