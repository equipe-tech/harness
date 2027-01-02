import { basename } from 'node:path'

import type { ProviderName } from '@harness/contracts/provider-account'
import { Effect, Option } from 'effect'
import type { FileSystem } from 'effect'

import { codexBaseFile } from './agent-session-files.ts'
import type { ParsedConversation } from './agent-session-messages.ts'
import { readSessionRecords, recordFolder, transcriptByteLimit } from './agent-session-reader.ts'
import type { SessionFile } from './agent-session-reader.ts'
import { claudeSession } from './claude-session.ts'
import { codexThreadNames } from './codex-projects.ts'
import { codexEntry, historyBase, parseCodexSession } from './codex-session.ts'
import type { CodexEntry } from './codex-session.ts'
import type { ProviderHomes } from './usage-transcript-files.ts'

type TranscriptRefusal = 'Limit' | 'Unreadable'

export type TranscriptReading = {
  readonly result: ParsedConversation | TranscriptRefusal
  readonly bytes: number
}

const readEntries = Effect.fnUntraced(function* (file: SessionFile, held: number, end?: number) {
  const entries: Array<CodexEntry> = []
  let located = false
  let size = held

  const { result, bytes } = yield* readSessionRecords(file, {
    ...(end !== undefined && { end }),
    limit: transcriptByteLimit,
    bytes: () => size,
    read: (record) => {
      located ||= Boolean(recordFolder('Codex', record))

      const entry = codexEntry(record, file.modifiedAt)

      if (entry !== undefined) {
        entries.push(entry)

        size += 'text' in entry ? entry.text.length * 2 : 0
      }
    },
  })

  return { result, bytes, entries, located, size }
})

type Entries = Effect.Success<ReturnType<typeof readEntries>>

const inheritedEntries = Effect.fnUntraced(function* (
  home: string,
  known: ReadonlyArray<SessionFile>,
  own: Entries,
) {
  const visited = new Set<string>()
  const inherited: Array<ReadonlyArray<CodexEntry>> = []
  let base = historyBase(own.entries)
  let { size, bytes } = own

  while (base !== undefined) {
    const file = visited.has(base.thread_id)
      ? Option.none<SessionFile>()
      : yield* codexBaseFile(home, known, base.thread_id)

    visited.add(base.thread_id)

    if (Option.isNone(file)) {
      return { result: 'Unreadable', entries: own.entries, bytes } as const
    }

    const prefix = yield* readEntries(file.value, size, base.end_byte_offset)

    bytes += prefix.bytes

    if (prefix.result !== 'Read') {
      return { result: prefix.result, entries: own.entries, bytes } as const
    }

    size = prefix.size

    inherited.unshift(prefix.entries.filter(({ _tag }) => _tag !== 'Meta'))

    base = historyBase(prefix.entries)
  }

  return { result: 'Read', entries: [...inherited.flat(), ...own.entries], bytes } as const
})

const readClaude = Effect.fnUntraced(function* (file: SessionFile) {
  const session = claudeSession({
    session: basename(file.path, '.jsonl'),
    at: file.modifiedAt,
  })

  let located = false

  const { result, bytes } = yield* readSessionRecords(file, {
    limit: transcriptByteLimit,
    bytes: session.bytes,
    read: (record) => {
      located ||= Boolean(recordFolder('Claude', record))

      session.read(record)
    },
  })

  if (result !== 'Read') {
    return { result, bytes }
  }

  return { result: located ? session.parse() : 'Unreadable', bytes } as const
})

export const makeTranscriptReader = Effect.fnUntraced(function* (
  homes: ProviderHomes,
  known: ReadonlyArray<SessionFile>,
) {
  const names = yield* Effect.cached(codexThreadNames(homes.codex))

  const readCodex = Effect.fnUntraced(function* (file: SessionFile) {
    const own = yield* readEntries(file, 0)

    if (own.result !== 'Read' || !own.located) {
      return {
        result: own.result === 'Read' ? 'Unreadable' : own.result,
        bytes: own.bytes,
      } as const
    }

    const whole = yield* inheritedEntries(homes.codex, known, own)
    const conversation = parseCodexSession(whole.entries, yield* names)
    const missing = conversation === 'Empty' && whole.result !== 'Read'

    return { result: missing ? whole.result : conversation, bytes: whole.bytes } as const
  })

  return (
    provider: ProviderName,
    file: SessionFile,
  ): Effect.Effect<TranscriptReading, never, FileSystem.FileSystem> =>
    provider === 'Claude' ? readClaude(file) : readCodex(file)
})
