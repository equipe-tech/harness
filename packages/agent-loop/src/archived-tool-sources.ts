import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Schema } from 'effect'

import { recallToolName } from './recall-records.ts'
import type { RunHistory } from './run-history.ts'

const shared = 0
const wordsPerGroup = 3
const groupBytes = wordsPerGroup * Uint32Array.BYTES_PER_ELEMENT
const maxBytes = 384 * 1024
const maskBits = 32

export const ToolSourceBytes = Schema.Uint8ArrayFromBase64.check(
  Schema.makeFilter((bytes) => bytes.length <= maxBytes && bytes.length % groupBytes === 0),
)

const sharedRecall = (event: ThreadEvent) =>
  event._tag === 'ToolCallStarted' && event.nested?.name === recallToolName

const sourceKey = (event: ThreadEvent) => {
  if (sharedRecall(event)) {
    return shared
  }

  if (
    event._tag === 'CellStarted' ||
    (event._tag === 'ItemCompleted' && event.item._tag === 'ToolCall') ||
    (event._tag === 'ToolCallStarted' && event.nested) ||
    (event._tag === 'ToolCallFinished' && !event.nested)
  ) {
    return Bun.hash.xxHash32(event.runId)
  }

  return undefined
}

export const archiveToolSources = (previous: Uint32Array | undefined) => {
  const groups: Array<number> = []
  let prefix = previous

  const add = (event: ThreadEvent) => {
    if (!prefix) {
      return
    }

    const key = sourceKey(event)

    if (key === undefined) {
      return
    }

    const last = groups.length - wordsPerGroup
    const start = groups[last + 1]
    const mask = groups[last + 2]

    if (
      groups[last] === key &&
      start !== undefined &&
      mask !== undefined &&
      event.sequence >= start &&
      event.sequence - start < maskBits
    ) {
      groups[last + 2] = mask | (1 << (event.sequence - start))

      return
    }

    if (
      event.sequence > 0xff_ff_ff_ff ||
      prefix.byteLength + groups.length * Uint32Array.BYTES_PER_ELEMENT >= maxBytes
    ) {
      prefix = undefined

      return
    }

    groups.push(key, event.sequence, 1)
  }

  const finish = () => {
    if (!prefix || groups.length === 0) {
      return prefix
    }

    const sources = new Uint32Array(prefix.length + groups.length)

    sources.set(prefix)

    sources.set(groups, prefix.length)

    return sources
  }

  return { add, finish }
}

const archivedSequences = (sources: Uint32Array | undefined, run: RunId, limit: number) => {
  if (!sources) {
    return undefined
  }

  const key = Bun.hash.xxHash32(run)
  const sequences = new Set<number>()

  for (let index = 0; index < sources.length; index += wordsPerGroup) {
    if (sources[index] !== key && sources[index] !== shared) {
      continue
    }

    const start = sources[index + 1]
    const mask = sources[index + 2]

    if (!start || !mask) {
      return undefined
    }

    for (let offset = 0; offset < maskBits; offset++) {
      if (mask & (1 << offset)) {
        sequences.add(start + offset)
      }
    }

    if (sequences.size > limit) {
      return undefined
    }
  }

  return sequences
}

const retainedSource = (event: ThreadEvent, runId: RunId) =>
  sharedRecall(event) ||
  ('runId' in event && event.runId === runId && sourceKey(event) !== undefined)

export const toolSourceSequences = (
  { archive, events }: RunHistory,
  target: { readonly runId: RunId; readonly sequence: number },
  limit: number,
) => {
  const after = events.at(-1)?.sequence

  const sequences = archivedSequences(archive?.toolSources, target.runId, limit)

  if (!sequences || after === undefined) {
    return undefined
  }

  for (const event of events) {
    if (retainedSource(event, target.runId)) {
      sequences.add(event.sequence)

      if (sequences.size > limit) {
        return undefined
      }
    }
  }

  if (target.sequence <= after) {
    sequences.add(target.sequence)
  }

  return sequences.size <= limit ? { sequences, after } : undefined
}
