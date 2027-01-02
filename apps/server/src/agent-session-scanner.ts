import { basename } from 'node:path'

import type { ProviderName } from '@harness/contracts/provider-account'
import { Clock, Effect, Option } from 'effect'

import { codexThreadOf, newestFirst, sessionFiles } from './agent-session-files.ts'
import { makeSessionFolders } from './agent-session-folders.ts'
import type { SessionFolder } from './agent-session-folders.ts'
import type { SessionConversation } from './agent-session-messages.ts'
import {
  metadataBudget,
  readSessionFolder,
  sessionFile,
  transcriptByteLimit,
} from './agent-session-reader.ts'
import type { SessionFile } from './agent-session-reader.ts'
import { makeTranscriptReader } from './agent-session-transcripts.ts'
import type { TranscriptReading } from './agent-session-transcripts.ts'
import { codexDesktopRoots, codexProjectRoots } from './codex-projects.ts'
import type { ProjectRoots } from './codex-projects.ts'
import type { ProviderHomes } from './usage-transcript-files.ts'

const recentWindow = 30 * 24 * 60 * 60 * 1000
const sessionLimit = 100
const providers: ReadonlyArray<ProviderName> = ['Claude', 'Codex']

type Folders = Effect.Success<ReturnType<typeof makeSessionFolders>>

type Located = {
  readonly provider: ProviderName
  readonly file: SessionFile
  readonly cwd: string
}

type Placed = Located & { readonly folder: SessionFolder }

type SessionGroup = {
  readonly path: string
  readonly providers: ReadonlyArray<ProviderName>
  readonly sessions: number
  readonly lastActiveAt: number
}

type SessionSummary = Omit<SessionConversation, 'messages'> & {
  readonly provider: ProviderName
  readonly messages: number
  readonly branch: string | null
  readonly lastActiveAt: number
}

const noRoots: ProjectRoots = new Map()

const threadKey = ({ provider, file }: Located) =>
  `${provider}:${(provider === 'Codex' ? codexThreadOf(file.path) : undefined) ?? file.path}`

const scanProvider = Effect.fnUntraced(function* (
  homes: ProviderHomes,
  provider: ProviderName,
  isMovable: Folders['isMovable'],
) {
  const { files, truncated } = yield* sessionFiles(homes, provider)
  const budget = metadataBudget()
  const codex = provider === 'Codex'
  const roots = codex ? yield* codexProjectRoots(homes.codex) : noRoots
  const desktop = yield* Effect.cached(codexDesktopRoots(homes.codex))
  const located: Array<Located> = []

  for (const file of files) {
    const recorded = yield* readSessionFolder(provider, file, budget)

    if (recorded === undefined) {
      continue
    }

    const thread = codex ? codexThreadOf(file.path) : undefined

    const moved =
      thread !== undefined && (yield* isMovable(recorded))
        ? (roots.get(thread) ?? (yield* desktop).get(thread))
        : undefined

    located.push({ provider, file, cwd: moved ?? recorded })
  }

  return { located, truncated: truncated || budget.truncated }
})

const grouped = (placed: ReadonlyArray<Placed>): ReadonlyArray<SessionGroup> =>
  Map.groupBy(placed, ({ folder }) => folder.key)
    .values()
    .flatMap((entries) => {
      const [first] = entries

      return first === undefined
        ? []
        : [
            {
              path: first.folder.path,
              providers: providers.filter((name) =>
                entries.some((entry) => entry.provider === name),
              ),
              sessions: new Set(entries.map(threadKey)).size,
              lastActiveAt: Math.max(...entries.map(({ file }) => file.modifiedAt)),
            },
          ]
    })
    .toArray()
    .sort(
      (left, right) =>
        right.lastActiveAt - left.lastActiveAt || left.path.localeCompare(right.path),
    )

const uncounted = new Set<TranscriptReading['result']>(['Empty'])

export const makeSessionScanner = (home: string, homes: ProviderHomes) => {
  let latest: Effect.Success<ReturnType<typeof scan>> | undefined

  const scan = Effect.fnUntraced(function* (folders: Folders) {
    const found = yield* Effect.forEach(
      providers,
      (provider) => scanProvider(homes, provider, folders.isMovable),
      { concurrency: 2 },
    )

    return {
      located: found.flatMap(({ located }) => located),
      truncated: found.some(({ truncated }) => truncated),
    }
  })

  const place = Effect.fnUntraced(function* (located: ReadonlyArray<Located>, folders: Folders) {
    const recorded = [...new Set(located.map(({ cwd }) => cwd))]
    const places = yield* Effect.forEach(recorded, folders.locate, { concurrency: 16 })
    const known = new Map(recorded.map((cwd, index) => [cwd, places[index] ?? Option.none()]))

    return located.flatMap((entry): ReadonlyArray<Placed> =>
      Option.toArray(known.get(entry.cwd) ?? Option.none()).map((folder) => ({ ...entry, folder })),
    )
  })

  const projects = Effect.fnUntraced(function* (added: ReadonlyArray<string>) {
    const folders = yield* makeSessionFolders(home, added)

    latest = yield* scan(folders)

    return {
      projects: grouped(yield* place(latest.located, folders)),
      truncated: latest.truncated,
    }
  })

  const recent = Effect.fnUntraced(function* (project: string, added: ReadonlyArray<string>) {
    const folders = yield* makeSessionFolders(home, added)
    const root = yield* folders.locate(project)

    if (Option.isNone(root)) {
      return []
    }

    latest ??= yield* scan(folders)

    const now = yield* Clock.currentTimeMillis
    const placed = yield* place(latest.located, folders)

    return placed
      .filter(
        ({ folder, file }) =>
          folder.key === root.value.key &&
          file.modifiedAt >= now - recentWindow &&
          file.modifiedAt <= now,
      )
      .sort((left, right) => newestFirst(left.file, right.file))
  })

  const reader = () =>
    makeTranscriptReader(
      homes,
      latest?.located.flatMap(({ provider, file }) => (provider === 'Codex' ? [file] : [])) ?? [],
    )

  const reread = Effect.fnUntraced(function* (
    read: Effect.Success<ReturnType<typeof reader>>,
    { provider, file: { path } }: Placed,
  ) {
    const file = yield* sessionFile(path)

    return Option.isSome(file)
      ? { ...(yield* read(provider, file.value)), file: file.value }
      : { result: 'Unreadable' as const, bytes: 0, file: undefined }
  })

  const sessions = Effect.fnUntraced(function* (project: string, added: ReadonlyArray<string>) {
    const read = yield* reader()
    const found = new Map<string, SessionSummary>()
    const seen = new Set<string>()
    let bytes = transcriptByteLimit
    let skipped = 0

    for (const entry of yield* recent(project, added)) {
      if (seen.has(threadKey(entry))) {
        continue
      }

      if (found.size === sessionLimit || entry.file.size > bytes) {
        skipped += 1

        continue
      }

      const reading = yield* reread(read, entry)

      bytes -= reading.bytes

      if (typeof reading.result === 'string') {
        skipped += uncounted.has(reading.result) ? 0 : 1

        continue
      }

      seen.add(threadKey(entry))

      const { messages, ...conversation } = reading.result
      const key = `${entry.provider}:${conversation.session}`

      if (!found.has(key)) {
        found.set(key, {
          ...conversation,
          provider: entry.provider,
          messages: messages.length,
          branch: entry.folder.branch,
          lastActiveAt: reading.file?.modifiedAt ?? entry.file.modifiedAt,
        })
      }
    }

    return { sessions: [...found.values()], skipped }
  })

  const find = Effect.fnUntraced(function* (
    target: { readonly project: string; readonly provider: ProviderName; readonly session: string },
    added: ReadonlyArray<string>,
  ) {
    const read = yield* reader()

    const candidates = (yield* recent(target.project, added)).filter(
      ({ provider }) => provider === target.provider,
    )

    const named = ({ file }: Placed) => basename(file.path).includes(target.session)

    const ordered = [
      ...candidates.filter(named),
      ...candidates.filter((candidate) => !named(candidate)),
    ]

    for (const entry of ordered) {
      const { result } = yield* reread(read, entry)

      if (typeof result !== 'string' && result.session === target.session) {
        return Option.some({ folder: entry.folder, conversation: result })
      }
    }

    return Option.none()
  })

  return { projects, sessions, find }
}
