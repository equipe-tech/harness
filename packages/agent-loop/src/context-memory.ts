import type { ThreadId } from '@harness/contracts/ids'
import type { MemoryEntry, MemoryPolicy } from '@harness/contracts/memory'
import { threadReferenceId } from '@harness/contracts/mention'
import { Context } from 'effect'
import type { Effect } from 'effect'

type Note = MemoryEntry & { readonly scope: 'project' | 'personal' }

type VisibleMemory = {
  readonly history: MemoryPolicy['history']
  readonly entries: ReadonlyArray<Note>
}

export class MemoryReader extends Context.Service<
  MemoryReader,
  (threadId: ThreadId) => Effect.Effect<VisibleMemory | undefined>
>()('@harness/agent-loop/MemoryReader') {}

const normalize = (term: string) => term.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase()

const memoryWords = (text: string) => new Set(normalize(text).match(/[\p{L}\p{N}]+/gu))

const match = (note: Note, terms: ReadonlySet<string>) => {
  const keys = memoryWords(note.topic)
  const values = memoryWords(note.text)
  let total = 0

  for (const word of terms) {
    if (keys.has(word)) {
      total += 4
    } else if (values.has(word)) {
      total++
    }
  }

  return total
}

export const rankedMemory = (memory: VisibleMemory, query?: string, kind?: Note['kind']) => {
  const words = query ? memoryWords(query) : undefined

  return memory.entries
    .filter((note) => !kind || note.kind === kind)
    .map((note) => ({ note, score: words ? match(note, words) : 1 }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ note }) => note)
}

export const memoryReference = ({ scope, kind, topic, text, source, updatedAt }: Note) => ({
  scope,
  kind,
  topic,
  text,
  updatedAt,
  ...(source && {
    source: { thread: threadReferenceId(source.thread), sequence: source.sequence },
  }),
})
