import { expect, test } from 'bun:test'

import { sentenceEnds, speechPieces, spokenWordAt } from './speech-words.ts'

const texts = (text: string, limit: number) => speechPieces(text, limit).map((piece) => piece.text)

const sentences = (text: string) => {
  const ends = sentenceEnds(text)

  return ends.map((end, index) => text.slice(ends[index - 1] ?? 0, end))
}

test('splits long text at sentences, keeps every word and never cuts a surrogate pair', () => {
  expect(texts('One two. Three four. Five.', 12)).toEqual(['One two.', 'Three four.', 'Five.'])
  expect(texts('よし。次「成功！」次', 8)).toEqual(['よし。', '次「成功！」次'])
  expect(texts('🙂'.repeat(5), 3)).toEqual(['🙂', '🙂', '🙂', '🙂', '🙂'])

  const text = 'First sentence. Second one.  Third one.'

  for (const piece of speechPieces(text, 16)) {
    expect(text.slice(piece.start, piece.start + piece.text.length)).toBe(piece.text)
  }
})

test('finds the sentences that speech can restart from', () => {
  expect(sentences('It says "Done." Restart. Go')).toEqual(['It says "Done." ', 'Restart. ', 'Go'])
  expect(sentences('测试通过了。现在可以合并。')).toEqual(['测试通过了。', '现在可以合并。'])
})

test('finds the word at an index, also where a script uses no spaces after a mark', () => {
  const text = 'قال (هل فشل؟)نعم، كان'

  expect(spokenWordAt('The cat saw', 5)).toEqual({ start: 4, end: 7 })

  expect(spokenWordAt(text, text.indexOf('نعم'))).toEqual({
    start: text.indexOf('نعم'),
    end: text.indexOf(' كان'),
  })
})
