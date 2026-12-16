const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

const excerpt = (text: string) => {
  let count = 0
  let cut = 0

  for (const { index } of graphemes.segment(text)) {
    if (count === 160) {
      return text.slice(0, cut).trimEnd() + '…'
    }

    cut = index

    count++
  }

  return text
}

const line = (text: string) => text + '\n'

const plainText: Bun.markdown.RenderCallbacks = {
  code: () => '',
  html: () => '',
  image: () => '',
  link: (label, { href }) => (label === href ? '' : label),
  heading: line,
  paragraph: line,
  listItem: line,
  tr: line,
  th: (text) => text + ' ',
  td: (text) => text + ' ',
  text: (text) => (text.startsWith('<') && text.endsWith('>') ? '' : text),
}

const clean = (text: string) =>
  text
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, (character) => (character === '\u200d' ? character : ' '))
    .replaceAll(/\b(?:[a-z][a-z0-9+.-]{0,31}:\/\/|mailto:|www\.)\S+/giu, '')
    .replaceAll(/\s+/gu, ' ')
    .trim()

export const threadAlertText = (kind: 'Done' | 'Waiting', text: string | null) => {
  if (!text) {
    return null
  }

  const source = Bun.stripANSI(text).replaceAll('\0', ' ')
  const rendered = Bun.markdown.render(source, plainText, { autolinks: true })

  const detail =
    kind === 'Waiting'
      ? clean(rendered)
      : rendered.split(/\r?\n/u).values().map(clean).find(Boolean)

  return detail ? excerpt(detail) : null
}
