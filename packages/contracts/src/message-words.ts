export type SearchRange = { readonly start: number; readonly end: number }

const alphanumeric = /[\p{L}\p{N}]/u
const letterMark = /(?![\uFE00-\uFE0F\u{E0100}-\u{E01EF}])[\p{Mn}\p{Mc}]/u
const spaceless = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/u
const lowercase = /\p{Ll}/u
const uppercase = /\p{Lu}/u
const digit = /\p{N}/u
const symbol = /\p{So}/u
const joinControl = /\u200C|\u200D/u
const apostrophe = /['’]/u
const combiningAccent = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\ufe20-\ufe2f]/u
const anyNonAscii = /[\u0080-\uffff]/u

export const kanaVoicingMark = /\u3099|\u309a/u

export const combiningAccentSource = combiningAccent.source

const strokeLetters = new Map([
  ['ł', 'l'],
  ['ø', 'o'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['ħ', 'h'],
  ['ı', 'i'],
])

const foldCharacter = (character: string) =>
  character
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .replace('ς', 'σ')
    .replace(/[‘’]/u, "'")
    .replace(/[łøđðħı]/u, (letter) => strokeLetters.get(letter) ?? letter)

const foldedUnits = new Map<string, string>()

const foldUnit = (character: string) => {
  const cached = foldedUnits.get(character)

  if (cached !== undefined) {
    return cached
  }

  const folded = foldCharacter(character)
  const unit = folded.length === 1 ? folded : character

  foldedUnits.set(character, unit)

  return unit
}

export const hasNonAscii = (text: string) => anyNonAscii.test(text)

export const foldInPlace = (text: string) =>
  text.replaceAll(/[\u0080-\uffff]/gu, foldUnit).toLowerCase()

export const lowerInPlace = (text: string) => {
  const lower = text.toLowerCase()

  return lower.length === text.length ? lower : foldInPlace(text)
}

export const stripAccents = (word: string) => word.replaceAll(/[\u0300-\u036f]/gu, '')

const inRanges = (code: number, ranges: ReadonlyArray<readonly [number, number]>) =>
  ranges.some(([from, through]) => code >= from && code <= through)

const ideographs = [
  [0x30_40, 0x30_ff],
  [0x34_00, 0x4d_bf],
  [0x4e_00, 0x9f_ff],
  [0xf9_00, 0xfa_ff],
] as const

const isCjk = (character: string) => inRanges(character.codePointAt(0) ?? 0, ideographs)

export const hasCjkWord = (token: string) =>
  Array.from(token).some(
    (character) =>
      isCjk(character) || inRanges(character.codePointAt(0) ?? 0, [[0xac_00, 0xd7_af]]),
  )

const isAccentAt = (text: string, at: number) => combiningAccent.test(text.charAt(at))

const marksContinueWord = (text: string, end: number) => {
  const character = text.charAt(end)

  return (
    (letterMark.test(character) && !combiningAccent.test(character)) ||
    (joinControl.test(character) && alphanumeric.test(text.charAt(end + 1)))
  )
}

const continuesWord = (previous: string, character: string) =>
  alphanumeric.test(previous) ||
  (letterMark.test(previous) && alphanumeric.test(character) && !spaceless.test(character))

const startsCasedWord = (previous: string, character: string, next: string) =>
  uppercase.test(character) &&
  (lowercase.test(previous) || (uppercase.test(previous) && lowercase.test(next)))

const startsInside = (previous: string, character: string, next: string) =>
  startsCasedWord(previous, character, next) ||
  digit.test(previous) !== digit.test(character) ||
  isCjk(character)

type Surroundings = {
  readonly beforePrevious: string
  readonly previous: string
  readonly character: string
  readonly next: string
}

const isWordStart = ({ beforePrevious, previous, character, next }: Surroundings) =>
  (alphanumeric.test(character) || symbol.test(character)) &&
  !(apostrophe.test(previous) && alphanumeric.test(beforePrevious)) &&
  (previous === '' ||
    !continuesWord(previous, character) ||
    startsInside(previous, character, next))

export const skipAccents = (text: string, from: number) => {
  let at = from

  while (at < text.length && isAccentAt(text, at)) {
    at += 1
  }

  return at
}

const skipAccentsBack = (text: string, from: number) => {
  let at = from

  while (at > 0 && isAccentAt(text, at)) {
    at -= 1
  }

  return at
}

export const isWordCharacter = (character: string) => alphanumeric.test(character)

const opensWithPunctuation = (character: string) =>
  !alphanumeric.test(character) && !symbol.test(character)

export const startsWordAt = (text: string, index: number) => {
  const character = text.charAt(index)

  if (opensWithPunctuation(character)) {
    return true
  }

  const previous = skipAccentsBack(text, index - 1)

  return isWordStart({
    beforePrevious: text.charAt(skipAccentsBack(text, previous - 1)),
    previous: text.charAt(previous),
    character,
    next: text.charAt(skipAccents(text, index + 1)),
  })
}

const accentRun = (text: string, at: number) => {
  let start = at

  while (start > 0 && isAccentAt(text, start - 1)) {
    start -= 1
  }

  return { start, end: skipAccents(text, at) }
}

export const wordEnds = (text: string) => {
  let run = { start: 0, end: -1 }

  const endsPlain = (end: number) =>
    end >= text.length ||
    (!marksContinueWord(text, end) &&
      (!alphanumeric.test(text.charAt(end)) || startsWordAt(text, end)))

  const endsAfterRun = () => {
    const next = text.charAt(run.end)

    if (next === '') {
      return true
    }

    if (marksContinueWord(text, run.end)) {
      return false
    }

    return (
      !alphanumeric.test(next) ||
      isWordStart({
        beforePrevious: text.charAt(run.start - 2),
        previous: text.charAt(run.start - 1),
        character: next,
        next: text.charAt(run.end + 1),
      })
    )
  }

  return (end: number) => {
    if (!isAccentAt(text, end) && !isAccentAt(text, end - 1)) {
      return endsPlain(end)
    }

    if (end < run.start || end > run.end) {
      run = accentRun(text, end)
    }

    return endsAfterRun()
  }
}

const hexId = /^(?=[a-f]*\d)[0-9a-f]{7,}$/iu

export const insideHexIds = (text: string) => {
  let run = { start: 0, end: -1, hex: false }

  return ({ start: hit, end: hitEnd }: SearchRange) => {
    if (hitEnd > run.end) {
      let start = hit
      let end = hitEnd

      while (start > 0 && alphanumeric.test(text.charAt(start - 1))) {
        start -= 1
      }

      while (end < text.length && alphanumeric.test(text.charAt(end))) {
        end += 1
      }

      run = { start, end, hex: hexId.test(text.slice(start, end)) }
    }

    return run.hex && run.start < hit
  }
}

export const nextCharacter = (text: string, at: number) =>
  at + ((text.codePointAt(at) ?? 0) > 0xff_ff ? 2 : 1)

export function* wordHits(searched: string, word: string | RegExp): Generator<SearchRange> {
  if (typeof word === 'string') {
    for (let at = searched.indexOf(word); at !== -1; at = searched.indexOf(word, at + 1)) {
      yield { start: at, end: at + word.length }
    }

    return
  }

  word.lastIndex = 0

  for (let match = word.exec(searched); match !== null; match = word.exec(searched)) {
    yield { start: match.index, end: match.index + match[0].length }

    word.lastIndex = nextCharacter(searched, match.index)
  }
}

export const droppedAccents =
  '\u0300\u0301\u0302\u0303\u0304\u0306\u0307\u0308\u0309\u030a\u030b\u030c\u030f\u0311\u031b\u0323\u0324\u0325\u0326\u0327\u0328\u032d\u032e\u0330\u0331'

const droppedAccent = new RegExp('[' + droppedAccents + ']', 'u')

export const isDecomposed = (text: string) => droppedAccent.test(text) || kanaVoicingMark.test(text)

const insideWord = String.raw`(?:(?<=[\p{L}\p{N}])${droppedAccent.source}+)?`

const voicedPattern = (character: string, escaped: string) => {
  const marks = ['\u3099', '\u309a'].filter(
    (mark) => (character + mark).normalize('NFC').length === 1,
  )

  return marks.length > 0 ? escaped + '[' + marks.join('') + ']?' : escaped
}

export const accentedWordPattern = (word: string, voiced = false) =>
  Array.from(word, (character) => {
    const escaped = character.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)

    return voiced ? voicedPattern(character, escaped) : escaped
  }).join(insideWord)
