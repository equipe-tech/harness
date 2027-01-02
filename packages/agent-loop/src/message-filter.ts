import { messageTokens } from '@harness/contracts/message-query'
import {
  droppedAccents,
  foldInPlace,
  hasNonAscii,
  stripAccents,
} from '@harness/contracts/message-words'
import { Array as Arr } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

const latinLetters = (from: number, through: number) =>
  Array.from({ length: through - from }, (_, offset) => String.fromCodePoint(from + offset))

const isPlainLetter = (character: string) => /^[a-z]$/u.test(character)

const accentedForms = Map.groupBy(
  [...latinLetters(0xc0, 0x2_50), ...latinLetters(0x1e_00, 0x1f_00)].filter((letter) =>
    isPlainLetter(foldInPlace(letter)),
  ),
  foldInPlace,
)

const sets = new Map([
  ['σ', '[σςΣ]'],
  ['ς', '[σςΣ]'],
  ["'", "['‘’]"],
])

const spelling = (character: string) => {
  const letter = foldInPlace(character)
  const upper = character.toUpperCase()

  if (isPlainLetter(letter)) {
    return `[${letter}${letter.toUpperCase()}${accentedForms.get(letter)?.join('') ?? ''}]`
  }

  if (upper !== character && upper.length === character.length) {
    return sets.get(character) ?? `[${character}${upper}]`
  }

  return sets.get(character) ?? (/[*?[]/u.test(character) ? `[${character}]` : character)
}

const strippedAtOnce = 6

const strippedBody = (sql: SqlClient.SqlClient) => {
  const steps = Arr.chunksOf(Array.from(droppedAccents), strippedAtOnce)

  const chain = steps.map((accents, step) => {
    const stripped = accents.reduce(
      (inner, accent) => sql`replace(${inner}, ${accent}, '')`,
      sql`body`,
    )

    return step === 0
      ? sql`step0 AS (SELECT ${stripped} AS body)`
      : sql`${sql(`step${step}`)} AS (SELECT ${stripped} AS body FROM ${sql(`step${step - 1}`)})`
  })

  return sql`WITH ${sql.csv(chain)} SELECT 1 FROM ${sql(`step${steps.length - 1}`)}`
}

const isWritten = (sql: SqlClient.SqlClient, word: string) => {
  const plain = stripAccents(foldInPlace(word))

  return hasNonAscii(plain) ? sql`0` : sql`instr(lower(body), ${plain}) > 0`
}

const isSpelled = (sql: SqlClient.SqlClient, word: string) =>
  sql`body GLOB ${`*${Array.from(word, spelling).join('')}*`}`

export const holdsSearchedWords = (sql: SqlClient.SqlClient, query: string) => {
  const words = Array.from(new Set(messageTokens(query).words), (word) => word.replaceAll('\0', ''))
  const written = sql.and(words.map((word) => isWritten(sql, word)))
  const spelled = sql.and(words.map((word) => isSpelled(sql, word)))

  return (text: Statement.Fragment) => sql`EXISTS (
    SELECT 1 FROM (SELECT ${text} AS body LIMIT 1) WHERE CASE
      WHEN length(body) = octet_length(body) THEN ${written}
      WHEN instr(CAST(body AS BLOB), x'cc') > 0 THEN EXISTS (${strippedBody(sql)} WHERE ${spelled})
      ELSE ${spelled}
    END
  )`
}
