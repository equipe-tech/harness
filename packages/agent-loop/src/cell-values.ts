import { Option, Schema } from 'effect'

export const cellKeyLimit = 256
export const cellValueLimit = 256 * 1024
const threadLimit = 1024 * 1024
const keyCountLimit = 1024
const writeLimit = 2 * keyCountLimit

export const decodeCellJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const Key = Schema.NonEmptyString.check(
  Schema.makeFilter((key) => key.isWellFormed() && !key.includes('\0')),
  Schema.makeFilter((key) => Buffer.byteLength(key) <= cellKeyLimit),
)

const Value = Schema.String.check(
  Schema.makeFilter(
    (json) => Buffer.byteLength(json) <= cellValueLimit && Option.isSome(decodeCellJson(json)),
  ),
)

const totalBytes = (values: ReadonlyArray<readonly [string, string | null]>) =>
  values.reduce(
    (sum, [key, json]) =>
      json === null ? sum : sum + Buffer.byteLength(key) + Buffer.byteLength(json),
    0,
  )

const withinThreadLimit = Schema.makeFilter(
  (values: ReadonlyArray<readonly [string, string | null]>) =>
    totalBytes(values) <= threadLimit && new Map(values).size === values.length,
)

export const CellValues = Schema.Array(Schema.Tuple([Key, Value])).check(
  Schema.isMaxLength(keyCountLimit),
  withinThreadLimit,
)

export type CellValues = typeof CellValues.Type

export const CellWrites = Schema.Array(Schema.Tuple([Key, Schema.NullOr(Value)])).check(
  Schema.isMaxLength(writeLimit),
  withinThreadLimit,
)

export type CellWrites = typeof CellWrites.Type

export const stageCellValues = (snapshot: CellValues) => {
  const values = new Map(snapshot)
  const writes = new Map<string, string | null>()
  let bytes = totalBytes(snapshot)

  const put = (key: string, json: string | null) => {
    if (writes.size >= writeLimit && !writes.has(key)) {
      return false
    }

    const previous = values.get(key)
    const keyBytes = Buffer.byteLength(key)
    const rest = bytes - (previous === undefined ? 0 : keyBytes + Buffer.byteLength(previous))

    if (json === null) {
      values.delete(key)

      bytes = rest
    } else {
      const size = Buffer.byteLength(json)
      const next = rest + keyBytes + size

      if (
        size > cellValueLimit ||
        next > threadLimit ||
        (previous === undefined && values.size >= keyCountLimit)
      ) {
        return false
      }

      values.set(key, json)

      bytes = next
    }

    writes.set(key, json)

    return true
  }

  return { get: (key: string) => values.get(key), put, writes }
}

export const mergeCellValues = (
  current: CellValues,
  writes: CellWrites,
): CellValues | undefined => {
  const values = new Map(current)

  for (const [key, json] of writes) {
    if (json === null) {
      values.delete(key)
    } else {
      values.set(key, json)
    }
  }

  const merged = Array.from(values)

  return merged.length <= keyCountLimit && totalBytes(merged) <= threadLimit ? merged : undefined
}
