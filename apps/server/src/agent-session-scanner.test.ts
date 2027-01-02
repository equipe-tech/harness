import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, Option } from 'effect'

import { makeSessionScanner } from './agent-session-scanner.ts'
import {
  claudeId,
  claudeLine,
  codexId,
  codexMessage,
  codexMeta,
  codexPrompt,
  jsonLines,
  runSessions,
  sessionNow,
  sessionWorld,
} from './agent-session.fixture.ts'
import { git } from './git-checkout.ts'

const day = 24 * 60 * 60 * 1000

const claudeTalk = (cwd: string, text = 'Fix it', session = claudeId) => [
  claudeLine('user', text, { cwd, sessionId: session }),
  claudeLine('assistant', 'Fixed.', { cwd, sessionId: session }),
]

const codexTalk = (cwd: string, text = 'Build it', fields = {}) => [
  codexMeta(cwd, fields),
  codexPrompt(text),
  codexMessage('assistant', 'Built.'),
]

test('sessions of both agents are grouped by project, newest first', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, claude, codex } = yield* sessionWorld
      const app = yield* project('app')
      const site = yield* project('site')

      yield* claude(claudeId, claudeTalk(app), sessionNow - 3 * day)

      yield* claude('other', claudeTalk(site, 'Site', 'other'), sessionNow - 2 * day)

      yield* codex(codexId, codexTalk(app), sessionNow - day)

      const scanner = makeSessionScanner(home, homes)

      expect(yield* scanner.projects([])).toEqual({
        projects: [
          {
            path: app,
            providers: ['Claude', 'Codex'],
            sessions: 2,
            lastActiveAt: sessionNow - day,
          },
          { path: site, providers: ['Claude'], sessions: 1, lastActiveAt: sessionNow - 2 * day },
        ],
        truncated: false,
      })

      const { sessions, skipped } = yield* scanner.sessions(app, [])

      expect(skipped).toBe(0)

      expect(sessions.map(({ provider, title, messages }) => [provider, title, messages])).toEqual([
        ['Codex', 'Build it', 2],
        ['Claude', 'Fix it', 2],
      ])
    }),
  ))

test('missing folders, the home folder, temporary folders and Harness worktrees are not offered', () =>
  runSessions(
    Effect.gen(function* () {
      const { fs, home, homes, claude } = yield* sessionWorld
      const owned = join(home, '.harness', 'worktrees', 'app', 'one')
      const download = join(home, 'Downloads', 'sample')

      yield* fs.makeDirectory(owned, { recursive: true })

      yield* fs.makeDirectory(download, { recursive: true })

      for (const [index, cwd] of [join(home, 'gone'), home, '/tmp', owned, download].entries()) {
        yield* claude(`session-${index}`, claudeTalk(cwd))
      }

      const scanner = makeSessionScanner(home, homes)

      expect((yield* scanner.projects([])).projects).toEqual([])

      expect((yield* scanner.projects([home])).projects).toMatchObject([
        { path: home, sessions: 1 },
      ])

      expect((yield* scanner.projects([owned])).projects).toEqual([])
    }),
  ))

test('sessions of a linked worktree belong to the main checkout and keep their own folder', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, claude } = yield* sessionWorld
      const app = yield* project('app')
      const tree = join(home, 'trees', 'feature')

      yield* git(app, ['init', '-b', 'main'])

      yield* git(app, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'start',
      ])

      yield* git(app, ['worktree', 'add', '-b', 'feature', tree])

      yield* claude(claudeId, claudeTalk(tree))

      const scanner = makeSessionScanner(home, homes)

      expect((yield* scanner.projects([])).projects).toMatchObject([{ path: app, sessions: 1 }])

      expect((yield* scanner.sessions(app, [])).sessions).toMatchObject([{ branch: 'feature' }])

      const target = { project: app, provider: 'Claude', session: claudeId } as const
      const found = Option.getOrThrow(yield* scanner.find(target, []))

      expect(found.folder).toMatchObject({ path: app, cwd: tree, branch: 'feature' })
    }),
  ))

test('broken, empty and subagent files do not stop the scan', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, write, claude, codex } = yield* sessionWorld
      const app = yield* project('app')
      const folder = join(homes.claude, 'projects', 'fixture')

      yield* write(join(folder, 'empty.jsonl'), '')

      yield* write(join(folder, 'broken.jsonl'), '{"cwd":\nnot json\n')

      yield* codex(codexId, codexTalk(app, 'Child', { source: { subagent: { other: 'review' } } }))

      const partial = `${jsonLines(claudeTalk(app))}{"type":"user","mess`

      yield* write(join(folder, `${claudeId}.jsonl`), partial)

      yield* claude('silent', [{ type: 'system', cwd: app }])

      const scanner = makeSessionScanner(home, homes)

      expect((yield* scanner.projects([])).projects).toMatchObject([
        { path: app, providers: ['Claude'] },
      ])

      expect(yield* scanner.sessions(app, [])).toMatchObject({
        sessions: [{ session: claudeId, messages: 2 }],
        skipped: 0,
      })
    }),
  ))

test('the folder is found ahead of a first prompt with an image above one mebibyte', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, claude } = yield* sessionWorld
      const app = yield* project('app')
      const image = { type: 'image', source: { type: 'base64', data: 'A'.repeat(3 * 1024 * 1024) } }

      yield* claude(claudeId, [
        claudeLine('user', [image, { type: 'text', text: 'Read this' }], { cwd: app }),
        claudeLine('assistant', 'A chart.'),
      ])

      const scanner = makeSessionScanner(home, homes)

      expect(yield* scanner.projects([])).toMatchObject({
        projects: [{ path: app }],
        truncated: false,
      })

      expect((yield* scanner.sessions(app, [])).sessions).toMatchObject([{ title: 'Read this' }])
    }),
  ))

test('only sessions of the last 30 days are listed', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, claude } = yield* sessionWorld
      const app = yield* project('app')

      yield* claude('old', claudeTalk(app, 'Old', 'old'), sessionNow - 31 * day)

      yield* claude('new', claudeTalk(app, 'New', 'new'), sessionNow - 29 * day)

      const { sessions } = yield* makeSessionScanner(home, homes).sessions(app, [])

      expect(sessions.map(({ session }) => session)).toEqual(['new'])
    }),
  ))

test('compressed, rewound and archived Codex rollouts form one conversation', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, write, codex } = yield* sessionWorld
      const app = yield* project('app')
      const rewound = '33333333-3333-4333-8333-333333333333'
      const kept = jsonLines(codexTalk(app, 'First'))

      const original =
        kept + jsonLines([codexPrompt('Discarded'), codexMessage('assistant', 'No.')])

      const archive = join(homes.codex, 'archived_sessions')

      yield* write(
        join(archive, `rollout-2026-12-20T09-00-00-${codexId}.jsonl.zst`),
        Bun.zstdCompressSync(original),
      )

      yield* codex(`${codexId}_${rewound}`, [
        codexMeta(app, { history_base: { thread_id: codexId, end_byte_offset: kept.length } }),
        codexPrompt('Second'),
        codexMessage('assistant', 'Yes.'),
      ])

      const target = { project: app, provider: 'Codex', session: codexId } as const
      const scanner = makeSessionScanner(home, homes)
      const { conversation } = Option.getOrThrow(yield* scanner.find(target, []))

      expect(conversation.messages.map(({ text }) => text)).toEqual([
        'First',
        'Built.',
        'Second',
        'Yes.',
      ])
    }),
  ))

test('a rewound Codex thread is listed once, from its newest rollout', () =>
  runSessions(
    Effect.gen(function* () {
      const { home, homes, project, codex } = yield* sessionWorld
      const app = yield* project('app')

      yield* codex(codexId, codexTalk(app, 'Before'), sessionNow - day)

      yield* codex(
        `${codexId}_33333333-3333-4333-8333-333333333333`,
        codexTalk(app, 'After'),
        sessionNow - day,
      )

      const scanner = makeSessionScanner(home, homes)

      expect((yield* scanner.projects([])).projects).toMatchObject([{ sessions: 1 }])

      expect((yield* scanner.sessions(app, [])).sessions).toMatchObject([{ title: 'After' }])
    }),
  ))

test('a Codex chat in a scratch folder follows the project it was moved to', () =>
  runSessions(
    Effect.gen(function* () {
      const { fs, home, homes, project, codex } = yield* sessionWorld
      const app = yield* project('app')
      const scratch = join(home, 'Documents', 'Codex', 'chat')

      yield* fs.makeDirectory(scratch, { recursive: true })

      yield* codex(codexId, codexTalk(scratch))

      const scanner = makeSessionScanner(home, homes)

      expect((yield* scanner.projects([])).projects).toEqual([])

      const database = new Database(join(homes.codex, 'state_5.sqlite'), { create: true })

      database.run('PRAGMA journal_mode = WAL')

      database.run('CREATE TABLE threads (id TEXT, project_id TEXT)')

      database.run('CREATE TABLE project_roots (project_id TEXT, path TEXT, position INTEGER)')

      database.run('INSERT INTO threads VALUES (?, ?)', [codexId, 'p'])

      database.run('INSERT INTO project_roots VALUES (?, ?, 0)', ['p', app])

      database.close()

      const before = (yield* fs.readDirectory(homes.codex)).toSorted()

      expect((yield* scanner.projects([])).projects).toMatchObject([{ path: app, sessions: 1 }])

      expect((yield* scanner.sessions(app, [])).sessions).toHaveLength(1)

      expect((yield* fs.readDirectory(homes.codex)).toSorted()).toEqual(before)
    }),
  ))
