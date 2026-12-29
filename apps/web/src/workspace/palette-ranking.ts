export type FoldedText = { readonly title: string; readonly detail: string }

type Ranked = { readonly text: FoldedText }

export const foldText = (text: string) =>
  text
    .toLowerCase()
    .replaceAll('ς', 'σ')
    .normalize('NFD')
    .replaceAll(/\p{M}+/gu, '')

export const foldedText = (title: string, detail = ''): FoldedText => ({
  title: foldText(title),
  detail: foldText(detail),
})

export const queryWords = (query: string) =>
  foldText(query)
    .split(/\s+/u)
    .filter((word) => word !== '')

const endsInWord = /[\p{L}\p{N}]$/u

const startsWord = (text: string, word: string) => {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!endsInWord.test(text.slice(0, at))) {
      return true
    }
  }

  return false
}

const matchQuality = ({ title, detail }: FoldedText, words: ReadonlyArray<string>) => {
  const phrase = words.join(' ')

  if (!words.every((word) => title.includes(word) || detail.includes(word))) {
    return undefined
  }

  const tests = [
    title === phrase,
    title.startsWith(phrase),
    words.every((word) => startsWord(title, word)),
    words.every((word) => title.includes(word)),
    true,
  ]

  return tests.indexOf(true)
}

const matchedEntries = <E extends Ranked>(
  entries: ReadonlyArray<E>,
  words: ReadonlyArray<string>,
) =>
  entries
    .flatMap((entry) => {
      const quality = matchQuality(entry.text, words)

      return quality === undefined ? [] : [{ entry, quality }]
    })
    .sort((left, right) => left.quality - right.quality)

export const rankedGroups = <E extends Ranked, G extends { readonly entries: ReadonlyArray<E> }>(
  groups: ReadonlyArray<G>,
  query: string,
) => {
  const words = queryWords(query)

  return groups
    .flatMap((group) => {
      const matches = matchedEntries(group.entries, words)
      const [best] = matches

      return best === undefined
        ? []
        : [
            {
              quality: best.quality,
              group: { ...group, entries: matches.map(({ entry }) => entry) },
            },
          ]
    })
    .sort((left, right) => left.quality - right.quality)
    .map(({ group }) => group)
}
