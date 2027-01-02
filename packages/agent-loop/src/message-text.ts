const snippetLength = 240
const snippetLead = 24
const contextLength = 4 * snippetLength

const links =
  /(?<code>^ {0,3}(?<fence>`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\k<fence>[^\n]*$|(?![\s\S]))|(?<ticks>`+)(?!`)[^\n]*?(?<!`)\k<ticks>(?!`))|!?\[(?<label>(?:[^[\]\\\n]|\\.)*)\]\((?:<[^<>\n]*>|[^\s()<>]*(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+"[^"\n]*")?\)/gmu

export const readableText = (text: string) => {
  if (!text.includes('](')) {
    return text
  }

  let readable = ''
  let cursor = 0

  for (const match of text.matchAll(links)) {
    readable += text.slice(cursor, match.index) + (match.groups?.['label'] ?? match[0])

    cursor = match.index + match[0].length
  }

  return readable + text.slice(cursor)
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const graphemeAt = (text: string, at: number) => {
  const from = Math.max(0, at - snippetLength)
  const segment = graphemes.segment(text.slice(from, at + snippetLength)).containing(at - from)
  const start = from + (segment?.index ?? at - from)

  return { start, end: start + (segment?.segment.length ?? 0) }
}

const snippetStart = (text: string, match: number) => {
  const lead = Math.max(0, match - snippetLead)

  if (lead === 0) {
    return 0
  }

  const start = lead + text.slice(lead, match).search(/\s/u) + 1
  const from = start > lead ? start : lead
  const grapheme = graphemeAt(text, from)

  return grapheme.start < from && grapheme.end <= match ? grapheme.end : from
}

type Mark = { readonly at: number; readonly mark: string }

const isFence = (text: string, { at, mark }: Mark) =>
  mark.length >= 3 && /(?:^|\n) {0,3}$/u.test(text.slice(Math.max(0, at - 4), at))

const isGlobstar = (text: string, { at }: Mark) =>
  text.charAt(at - 1) === '/' && text.charAt(at + 2) === '/'

const boldMarks = (text: string, marks: ReadonlyArray<Mark>) => {
  const hidden: Array<Mark> = []
  let opener: Mark | undefined

  for (const mark of marks) {
    if (mark.mark.startsWith('\n')) {
      opener = undefined
    } else if (isGlobstar(text, mark)) {
      continue
    } else if (opener !== undefined && /\S/u.test(text.charAt(mark.at - 1))) {
      hidden.push(opener, mark)

      opener = undefined
    } else if (/\S/u.test(text.charAt(mark.at + 2))) {
      opener = mark
    }
  }

  return hidden
}

const closingMark = (marks: ReadonlyArray<Mark>, index: number, { mark }: Mark, fenced: boolean) =>
  marks.findIndex(
    (later, at) => at > index && (later.mark === mark || (!fenced && later.mark.startsWith('\n'))),
  )

const hiddenMarks = (text: string, marks: ReadonlyArray<Mark>) => {
  const hidden: Array<Mark> = []
  const prose: Array<Mark> = []
  let after = -1

  for (const [index, mark] of marks.entries()) {
    if (index <= after) {
      continue
    }

    if (!mark.mark.startsWith('`')) {
      prose.push(mark)

      continue
    }

    const fenced = isFence(text, mark)
    const closing = closingMark(marks, index, mark, fenced)
    const closer = marks[closing]

    if (closer?.mark === mark.mark) {
      hidden.push(mark, closer)

      after = closing
    } else if (fenced) {
      hidden.push(mark)

      break
    }
  }

  return [...hidden, ...boldMarks(text, prose)].sort((left, right) => left.at - right.at)
}

const withoutMarks = (text: string, start: number, end: number) => {
  const excerpt = text.slice(start, end)

  if (!/[*`]/u.test(excerpt)) {
    return excerpt
  }

  const from = Math.max(0, start - contextLength, text.lastIndexOf('\n\n', start))
  const context = text.slice(from, end + contextLength)

  const marks = Array.from(context.matchAll(/`+|\*\*|\n[^\S\n]*\n/gu), (match) => ({
    at: match.index,
    mark: match[0],
  }))

  let cursor = start - from
  let shown = ''

  for (const { at, mark } of hiddenMarks(context, marks)) {
    if (at >= end - from) {
      break
    }

    shown += context.slice(cursor, Math.max(cursor, at))

    cursor = Math.max(cursor, at + mark.length)
  }

  return shown + context.slice(cursor, end - from)
}

export const messageSnippet = (text: string, match: number) => {
  const start = snippetStart(text, match)
  const limit = Math.min(text.length, start + snippetLength * 2)
  const read = limit < text.length ? graphemeAt(text, limit - 1).end : limit

  const shown = withoutMarks(text, start, read)
    .replaceAll(/<input\b[^<>]*>/giu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()

  const longest = snippetLength - 2
  const end = shown.length > longest ? graphemeAt(shown, longest).start : shown.length
  const cut = end < shown.length || read < text.length

  return `${start > 0 ? '…' : ''}${shown.slice(0, end)}${cut ? '…' : ''}`.toWellFormed()
}
