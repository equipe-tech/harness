import { dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { Schema, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import type { ProviderHomes } from './usage-transcript-files.ts'

export const sessionNow = Date.UTC(2026, 11, 20, 12)

export const claudeId = '11111111-1111-4111-8111-111111111111'

export const codexId = '22222222-2222-4222-8222-222222222222'

type Line = Readonly<Record<string, Schema.Json>>

export const jsonLines = (lines: ReadonlyArray<Line>) =>
  lines.map((line) => JSON.stringify(line)).join('\n') + '\n'

export const claudeLine = (
  type: 'user' | 'assistant',
  content: Schema.Json,
  fields: Line = {},
) => ({
  type,
  timestamp: '2026-12-20T10:00:00.000Z',
  sessionId: claudeId,
  ...fields,
  message: {
    role: type,
    ...(type === 'assistant' && { model: 'claude-opus-5-6' }),
    content,
  },
})

export const codexMeta = (cwd: string, fields: Line = {}) => ({
  type: 'session_meta',
  timestamp: '2026-12-20T10:00:00.000Z',
  payload: { id: codexId, cwd, ...fields },
})

export const codexPrompt = (message: string) => ({
  type: 'event_msg',
  timestamp: '2026-12-20T10:00:01.000Z',
  payload: { type: 'user_message', message },
})

export const codexMessage = (role: 'user' | 'assistant', text: string, fields: Line = {}) => ({
  type: 'response_item',
  timestamp: '2026-12-20T10:00:02.000Z',
  payload: {
    type: 'message',
    role,
    content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
    ...fields,
  },
})

export const sessionWorld = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'agent-session-' }))
  const home = join(root, 'home')
  const homes: ProviderHomes = { claude: join(home, '.claude'), codex: join(home, '.codex') }

  const write = Effect.fnUntraced(function* (
    path: string,
    content: string | Uint8Array,
    at = sessionNow - 60_000,
  ) {
    yield* fs.makeDirectory(dirname(path), { recursive: true })

    yield* typeof content === 'string'
      ? fs.writeFileString(path, content)
      : fs.writeFile(path, content)

    yield* fs.utimes(path, at / 1000, at / 1000)

    return path
  })

  const project = Effect.fnUntraced(function* (name: string) {
    const path = join(home, 'work', name)

    yield* fs.makeDirectory(path, { recursive: true })

    return path
  })

  const claude = (name: string, lines: ReadonlyArray<Line>, at?: number) =>
    write(join(homes.claude, 'projects', 'fixture', `${name}.jsonl`), jsonLines(lines), at)

  const codex = (name: string, lines: ReadonlyArray<Line>, at?: number) =>
    write(
      join(
        homes.codex,
        'sessions',
        '2026',
        '12',
        '20',
        `rollout-2026-12-20T10-00-00-${name}.jsonl`,
      ),
      jsonLines(lines),
      at,
    )

  yield* fs.makeDirectory(home, { recursive: true })

  yield* TestClock.setTime(sessionNow)

  return { fs, root, home, homes, write, project, claude, codex }
})

export const runSessions = <A, E>(
  scenario: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>,
) =>
  scenario.pipe(
    Effect.scoped,
    Effect.provide([BunServices.layer, TestClock.layer()]),
    Effect.runPromise,
  )
