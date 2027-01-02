type TextDirection = 'ltr' | 'rtl'

const rtlLetter = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u

const anyLetter = /\p{L}/u
const sentenceEnd = /(?<=[.!?؟．！？])(?<!\b(?:e[.．]g|i[.．]e)[.．])[\s\u200B]+|\n+/iu

const wordSeparator = new RegExp(
  `[\\s\\u200B\\u2013\\u2014]+|(?<=${rtlLetter.source})/(?=${rtlLetter.source})`,
  'u',
)

const counted = (directions: ReadonlyArray<TextDirection | undefined>) => {
  const known = directions.filter((direction) => direction !== undefined)
  const rtl = known.filter((direction) => direction === 'rtl').length

  return { first: known[0], lead: rtl - (known.length - rtl) }
}

const leading = ({ first, lead }: ReturnType<typeof counted>, tie = first) => {
  if (lead === 0) {
    return tie
  }

  return lead > 0 ? 'rtl' : 'ltr'
}

const wordDirection = (word: string): TextDirection | undefined => {
  const letter = anyLetter.exec(word)?.[0]

  if (letter === undefined) {
    return undefined
  }

  return rtlLetter.test(letter) ? 'rtl' : 'ltr'
}

const wordMajority = (text: string) =>
  leading(counted(text.split(wordSeparator).map(wordDirection)))

export const textDirection = (text: string): TextDirection | undefined => {
  if (!rtlLetter.test(text)) {
    return anyLetter.test(text) ? 'ltr' : undefined
  }

  return leading(counted(text.split(sentenceEnd).map(wordMajority)), wordMajority(text))
}
