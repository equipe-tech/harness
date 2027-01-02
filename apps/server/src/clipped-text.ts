const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const clippedText = (text: string, limit: number) =>
  text.length > limit
    ? `${text
        .slice(0, limit - 1)
        .replace(/\p{Cs}$/u, '')
        .trimEnd()}…`
    : text

export const clippedExcerpt = (text: string, limit: number) =>
  text.length > limit
    ? `${text.slice(0, graphemes.segment(text).containing(limit - 1)?.index).trimEnd()}…`
    : text
