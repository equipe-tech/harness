import { Option, Schema } from 'effect'

export const cellKeyLimit = 256
export const cellValueLimit = 256 * 1024
const threadLimit = 1024 * 1024
const keyCountLimit = 1024

const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const Entry = Schema.Tuple([
  Schema.NonEmptyString.check(
    Schema.makeFilter((key) => key.isWellFormed() && !key.includes('\0')),
    Schema.makeFilter((key) => Buffer.byteLength(key) <= cellKeyLimit),
  ),
  Schema.String.check(Schema.makeFilter((json) => Buffer.byteLength(json) <= cellValueLimit)),
])

type Entries = ReadonlyArray<typeof Entry.Type>

const totalBytes = (values: Entries) =>
  values.reduce((sum, [key, json]) => sum + Buffer.byteLength(key) + Buffer.byteLength(json), 0)

export const CellValues = Schema.Array(Entry).check(
  Schema.isMaxLength(keyCountLimit),
  Schema.makeFilter(
    (values) =>
      totalBytes(values) <= threadLimit &&
      new Map(values).size === values.length &&
      values.every(([, json]) => Option.isSome(parseJson(json))),
  ),
)

export type CellValues = typeof CellValues.Type

export const stageCellValues = (snapshot: CellValues) => {
  const values = new Map(snapshot)
  const writes = new Map<string, string>()
  let bytes = totalBytes(snapshot)

  const put = (key: string, json: string) => {
    const size = Buffer.byteLength(json)
    const previous = values.get(key)

    const next =
      bytes +
      size +
      (previous === undefined ? Buffer.byteLength(key) : -Buffer.byteLength(previous))

    if (
      size > cellValueLimit ||
      next > threadLimit ||
      (previous === undefined && values.size >= keyCountLimit)
    ) {
      return false
    }

    bytes = next

    values.set(key, json)

    writes.set(key, json)

    return true
  }

  return { get: (key: string) => values.get(key), put, writes }
}

export const mergeCellValues = (
  current: CellValues,
  writes: CellValues,
): CellValues | undefined => {
  const merged = Array.from(new Map([...current, ...writes]))

  return merged.length <= keyCountLimit && totalBytes(merged) <= threadLimit ? merged : undefined
}
