const foldableCharacter = /[ς‘’“”]/u

const foldCharacters = (text: string) =>
  foldableCharacter.test(text)
    ? text
        .replaceAll('ς', 'σ')
        .replaceAll(/[‘’]/gu, "'")
        .replaceAll(/[“”]/gu, '"')
    : text

const foldCase = (text: string) => foldCharacters(text.replaceAll('İ', 'i').toLowerCase())

const escapePattern = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)

const foldedPattern = (text: string) =>
  escapePattern(text).replaceAll(/i(?!\u0307)/gu, String.raw`i\u0307?`)

const directAsciiPattern = (text: string) =>
  escapePattern(text)
    .replaceAll('i', String.raw`(?:i\u0307?|\u0130)`)
    .replaceAll('k', String.raw`[k\u212a]`)
    .replaceAll("'", String.raw`['\u2018\u2019]`)
    .replaceAll('"', String.raw`["\u201c\u201d]`)

const wholeCharacterEnd = String.raw`(?![\p{M}\u1160-\u11FF\uD7B0-\uD7FF])`

const characterEnds = [
  { ending: /[\u1160-\u11A7\uD7B0-\uD7CA]$/u, end: wholeCharacterEnd },
  {
    ending: /[\u11A8-\u11FF\uD7CB-\uD7FF]$/u,
    end: String.raw`(?![\p{M}\u11A8-\u11FF\uD7CB-\uD7FF])`,
  },
  { ending: /\p{M}$/u, end: String.raw`(?!\p{M})` },
]

const wholeCharacterEndFor = (text: string) =>
  characterEnds.find(({ ending }) => ending.test(text))?.end ?? ''

const splitsCharacter = (text: string, end: number, unfolded: boolean) => {
  const next = text.charCodeAt(end)

  if (!(next >= 0x3_00) || (unfolded && next > 0x3_6f)) {
    return false
  }

  const pair = text.slice(end - 1, end + 1)

  return (unfolded ? foldCase(pair) : pair).normalize('NFC').length === 1
}

const matchMixedForms = (pattern: string) =>
  pattern.replaceAll(/\P{ASCII}/gu, (character: string, offset: number) => {
    const parts = Array.from(character.normalize('NFD'))

    if (parts.length === 1) {
      return character
    }

    const end = offset + character.length === pattern.length ? wholeCharacterEnd : ''

    const decomposed = parts.slice(1).map(
      (_, index) =>
        escapePattern(
          parts
            .slice(0, index + 1)
            .join('')
            .normalize('NFC') + parts.slice(index + 1).join(''),
        ) + end,
    )

    return `(?:${[character, ...decomposed].join('|')})`
  })

type CompiledQuery = {
  readonly query: string
  readonly folded: string
  readonly pattern: RegExp | null
  readonly dotted: RegExp | null
  readonly unfolded: boolean
}

const formsPattern = (folded: string, composed: string, decomposed: string, anchor: string) => {
  const forms = [...new Set([decomposed, folded, composed])]

  const spelled = new Map(
    forms.map((form) => [
      form,
      form
        .split(/\s+/u)
        .map(foldedPattern)
        .join(String.raw`\s+`),
    ]),
  )

  if (forms.length === 1) {
    return new RegExp(`${anchor}(?:${[...spelled.values()].join('|')})`, 'gu')
  }

  const literal = (spelled.get(composed) ?? '') + (composed === decomposed ? wholeCharacterEnd : '')

  const alternatives = forms.map((form) => {
    const end = form === decomposed ? wholeCharacterEnd : ''
    const typed = forms.length > 2 && form === folded ? wholeCharacterEndFor(folded) : ''

    return (spelled.get(form) ?? '') + end + typed
  })

  const mixed = matchMixedForms(literal)

  return new RegExp(
    `${anchor}(?:${[...alternatives, ...(mixed === literal ? [] : [mixed])].join('|')})`,
    'gu',
  )
}

const compile = (query: string): CompiledQuery => {
  const folded = foldCase(query)
  const composed = foldCase(query.normalize('NFC'))
  const decomposed = foldCase(query.normalize('NFD'))
  const words = folded.split(/\s+/u)
  const single = folded === composed && folded === decomposed
  const unfolded = single && /^\p{ASCII}{3,}$/u.test(folded)
  const anchor = words[0] === '' ? String.raw`(?<!\s)` : ''

  if (unfolded) {
    const pattern = new RegExp(
      `${anchor}${words.map(directAsciiPattern).join(String.raw`\s+`)}`,
      'gi',
    )

    return { query, folded, pattern, dotted: null, unfolded }
  }

  if (words.length > 1 || !single) {
    const pattern = formsPattern(folded, composed, decomposed, anchor)

    return { query, folded, pattern, dotted: null, unfolded }
  }

  const dotted = folded.includes('i') ? new RegExp(foldedPattern(folded), 'gu') : null

  return { query, folded, pattern: null, dotted, unfolded }
}

let latest: CompiledQuery | undefined

const compiledQuery = (query: string) => {
  if (latest?.query !== query) {
    latest = compile(query)
  }

  return latest
}

type Occurrence = { readonly offset: number; readonly length: number }

const patternOccurrences = (text: string, pattern: RegExp, unfolded: boolean) => {
  const found: Array<Occurrence> = []

  pattern.lastIndex = 0

  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [{ length }] = match

    if (length === 0) {
      pattern.lastIndex += 1
    } else if (splitsCharacter(text, pattern.lastIndex, unfolded)) {
      pattern.lastIndex = match.index + ((text.codePointAt(match.index) ?? 0) > 0xff_ff ? 2 : 1)
    } else {
      found.push({ offset: match.index, length })
    }
  }

  return found
}

const literalOccurrences = (text: string, query: string) => {
  const found: Array<Occurrence> = []

  for (
    let offset = text.indexOf(query);
    offset !== -1;
    offset = text.indexOf(query, offset + query.length)
  ) {
    if (!splitsCharacter(text, offset + query.length, false)) {
      found.push({ offset, length: query.length })
    }
  }

  return found
}

export const findOccurrences = (text: string, query: string): ReadonlyArray<Occurrence> => {
  if (text === '' || query === '') {
    return []
  }

  const { folded, pattern, dotted, unfolded } = compiledQuery(query)
  const searched = unfolded ? text : foldCase(text)
  const expression = pattern ?? (searched.includes('\u0307') ? dotted : null)

  return expression === null
    ? literalOccurrences(searched, folded)
    : patternOccurrences(searched, expression, unfolded)
}
